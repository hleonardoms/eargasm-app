// Eargasm audio engine.
//
// Captures all system audio through a Core Audio process tap (muted at the
// source), runs it through a parametric EQ (cascaded RBJ biquads) and plays it
// on the chosen output device through a private aggregate device.
//
// Protocol: newline-delimited JSON on stdin (commands) and stdout (events).

import Foundation
import CoreAudio
import AudioToolbox
import Accelerate
import Darwin

// MARK: - Output

let stdoutLock = NSLock()

func emit(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj) else { return }
    stdoutLock.lock()
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
    stdoutLock.unlock()
}

func emitError(_ message: String, _ status: OSStatus = noErr) {
    var msg = message
    if status != noErr { msg += " (OSStatus \(status))" }
    emit(["type": "error", "message": msg])
}

// MARK: - Core Audio helpers

let systemObject = AudioObjectID(kAudioObjectSystemObject)

func address(_ selector: AudioObjectPropertySelector,
             _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
}

func getValue<T>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector,
                 _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal, initial: T) -> T? {
    var addr = address(selector, scope)
    var value = initial
    var size = UInt32(MemoryLayout<T>.size)
    let status = withUnsafeMutablePointer(to: &value) { AudioObjectGetPropertyData(object, &addr, 0, nil, &size, $0) }
    return status == noErr ? value : nil
}

func getString(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String? {
    var addr = address(selector)
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    var value: Unmanaged<CFString>?
    let status = withUnsafeMutablePointer(to: &value) { AudioObjectGetPropertyData(object, &addr, 0, nil, &size, $0) }
    guard status == noErr, let v = value else { return nil }
    return v.takeRetainedValue() as String
}

func allDeviceIDs() -> [AudioObjectID] {
    var addr = address(kAudioHardwarePropertyDevices)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(systemObject, &addr, 0, nil, &size) == noErr, size > 0 else { return [] }
    var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(systemObject, &addr, 0, nil, &size, &ids) == noErr else { return [] }
    return ids
}

func outputChannelCount(_ device: AudioObjectID) -> Int {
    channelCount(device, kAudioObjectPropertyScopeOutput)
}

func channelCount(_ device: AudioObjectID, _ scope: AudioObjectPropertyScope) -> Int {
    var addr = address(kAudioDevicePropertyStreamConfiguration, scope)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(device, &addr, 0, nil, &size) == noErr, size > 0 else { return 0 }
    let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: 16)
    defer { raw.deallocate() }
    guard AudioObjectGetPropertyData(device, &addr, 0, nil, &size, raw) == noErr else { return 0 }
    let list = UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self))
    return list.reduce(0) { $0 + Int($1.mNumberChannels) }
}

func defaultOutputDevice() -> AudioObjectID? {
    getValue(systemObject, kAudioHardwarePropertyDefaultOutputDevice, initial: AudioObjectID(kAudioObjectUnknown))
}

func defaultInputDevice() -> AudioObjectID? {
    getValue(systemObject, kAudioHardwarePropertyDefaultInputDevice, initial: AudioObjectID(kAudioObjectUnknown))
}

func streamCount(_ device: AudioObjectID, _ scope: AudioObjectPropertyScope) -> Int {
    var addr = address(kAudioDevicePropertyStreams, scope)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(device, &addr, 0, nil, &size) == noErr else { return 0 }
    return Int(size) / MemoryLayout<AudioStreamID>.size
}

/// Virtual loopback devices (BlackHole & co.) must never be offered as a microphone.
func isVirtualCable(_ name: String) -> Bool {
    name.localizedCaseInsensitiveContains("BlackHole")
}

struct OutputDevice {
    let id: AudioObjectID
    let uid: String
    let name: String
    let channels: Int
}

func outputDevices() -> [OutputDevice] {
    devices(kAudioObjectPropertyScopeOutput)
}

func inputDevices() -> [OutputDevice] {
    devices(kAudioObjectPropertyScopeInput).filter { !isVirtualCable($0.name) }
}

func devices(_ scope: AudioObjectPropertyScope) -> [OutputDevice] {
    allDeviceIDs().compactMap { id in
        let channels = channelCount(id, scope)
        guard channels > 0,
              let uid = getString(id, kAudioDevicePropertyDeviceUID),
              let name = getString(id, kAudioObjectPropertyName),
              !uid.hasPrefix("com.eargasm.") else { return nil }
        return OutputDevice(id: id, uid: uid, name: name, channels: channels)
    }
}

/// Device + safety offset + first stream latency, in frames, for one direction.
func ioLatencyFrames(_ device: AudioObjectID, _ scope: AudioObjectPropertyScope) -> UInt32 {
    let device_ = getValue(device, kAudioDevicePropertyLatency, scope, initial: UInt32(0)) ?? 0
    let safety = getValue(device, kAudioDevicePropertySafetyOffset, scope, initial: UInt32(0)) ?? 0
    var stream: UInt32 = 0
    var addr = address(kAudioDevicePropertyStreams, scope)
    var size: UInt32 = 0
    if AudioObjectGetPropertyDataSize(device, &addr, 0, nil, &size) == noErr, size > 0 {
        var ids = [AudioStreamID](repeating: 0, count: Int(size) / MemoryLayout<AudioStreamID>.size)
        if AudioObjectGetPropertyData(device, &addr, 0, nil, &size, &ids) == noErr, let first = ids.first {
            stream = getValue(first, kAudioStreamPropertyLatency, initial: UInt32(0)) ?? 0
        }
    }
    return device_ + safety + stream
}

func ownProcessObject() -> AudioObjectID {
    var addr = address(kAudioHardwarePropertyTranslatePIDToProcessObject)
    var pid = getpid()
    var object = AudioObjectID(kAudioObjectUnknown)
    var size = UInt32(MemoryLayout<AudioObjectID>.size)
    AudioObjectGetPropertyData(systemObject, &addr, UInt32(MemoryLayout<pid_t>.size), &pid, &size, &object)
    return object
}

// MARK: - DSP

struct Biquad {
    var b0 = 1.0, b1 = 0.0, b2 = 0.0, a1 = 0.0, a2 = 0.0
}

struct BandState {
    var z1L = 0.0, z2L = 0.0, z1R = 0.0, z2R = 0.0
}

func designBiquad(type: String, freq: Double, gainDB: Double, q: Double, sampleRate: Double) -> Biquad {
    let f = min(max(freq, 10), sampleRate * 0.45)
    let Q = max(q, 0.05)
    let A = pow(10, gainDB / 40)
    let w0 = 2 * Double.pi * f / sampleRate
    let cw = cos(w0), sw = sin(w0)
    let alpha = sw / (2 * Q)
    let sqA2a = 2 * sqrt(A) * alpha
    var b0, b1, b2, a0, a1, a2: Double

    switch type {
    case "lowshelf":
        b0 = A * ((A + 1) - (A - 1) * cw + sqA2a)
        b1 = 2 * A * ((A - 1) - (A + 1) * cw)
        b2 = A * ((A + 1) - (A - 1) * cw - sqA2a)
        a0 = (A + 1) + (A - 1) * cw + sqA2a
        a1 = -2 * ((A - 1) + (A + 1) * cw)
        a2 = (A + 1) + (A - 1) * cw - sqA2a
    case "highshelf":
        b0 = A * ((A + 1) + (A - 1) * cw + sqA2a)
        b1 = -2 * A * ((A - 1) + (A + 1) * cw)
        b2 = A * ((A + 1) + (A - 1) * cw - sqA2a)
        a0 = (A + 1) - (A - 1) * cw + sqA2a
        a1 = 2 * ((A - 1) - (A + 1) * cw)
        a2 = (A + 1) - (A - 1) * cw - sqA2a
    case "lowpass":
        b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = (1 - cw) / 2
        a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha
    case "highpass":
        b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = (1 + cw) / 2
        a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha
    case "notch":
        b0 = 1; b1 = -2 * cw; b2 = 1
        a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha
    case "bandpass":
        b0 = alpha; b1 = 0; b2 = -alpha
        a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha
    default: // peaking
        b0 = 1 + alpha * A; b1 = -2 * cw; b2 = 1 - alpha * A
        a0 = 1 + alpha / A; a1 = -2 * cw; a2 = 1 - alpha / A
    }
    return Biquad(b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0)
}

struct BandParams {
    var type: String
    var freq: Double
    var gain: Double
    var q: Double
    var enabled: Bool
}

/// Feed-forward stereo-linked compressor with a soft knee, smoothed in the gain
/// domain. Parameters are plain stores from the control thread; the render thread
/// only reads them, so a torn update at worst affects one sample.
final class Compressor {
    var enabled = false
    var thresholdDB: Float = -24
    var ratio: Float = 3
    var kneeDB: Float = 6
    var makeupDB: Float = 0
    private var attackCoef: Float = 0
    private var releaseCoef: Float = 0
    private var attackMs = 10.0
    private var releaseMs = 150.0
    private var sampleRate = 48000.0

    // Render state.
    private var envDB: Float = 0
    /// Deepest gain reduction since the meter last read it (<= 0 dB).
    var maxReductionDB: Float = 0

    init() { updateCoefficients() }

    func configure(enabled: Bool, thresholdDB: Double, ratio: Double, attackMs: Double,
                   releaseMs: Double, kneeDB: Double, makeupDB: Double) {
        self.enabled = enabled
        self.thresholdDB = Float(thresholdDB)
        self.ratio = Float(max(ratio, 1))
        self.kneeDB = Float(max(kneeDB, 0))
        self.makeupDB = Float(makeupDB)
        self.attackMs = max(attackMs, 0.05)
        self.releaseMs = max(releaseMs, 1)
        updateCoefficients()
    }

    func setSampleRate(_ rate: Double) {
        guard rate > 0 else { return }
        sampleRate = rate
        updateCoefficients()
    }

    private func updateCoefficients() {
        attackCoef = Float(exp(-1 / (attackMs * 0.001 * sampleRate)))
        releaseCoef = Float(exp(-1 / (releaseMs * 0.001 * sampleRate)))
    }

    @inline(__always)
    func process(_ l: Float, _ r: Float) -> (Float, Float) {
        guard enabled else { envDB = 0; return (l, r) }
        let level = 20 * log10f(max(max(abs(l), abs(r)), 1e-6))
        let over = level - thresholdDB
        let slope = 1 / ratio - 1
        var target: Float = 0
        if kneeDB > 0, abs(over) <= kneeDB / 2 {
            let t = over + kneeDB / 2
            target = slope * t * t / (2 * kneeDB)
        } else if over > 0 {
            target = slope * over
        }
        let coef = target < envDB ? attackCoef : releaseCoef
        envDB = coef * envDB + (1 - coef) * target
        if envDB < maxReductionDB { maxReductionDB = envDB }
        let g = powf(10, (envDB + makeupDB) / 20)
        return (l * g, r * g)
    }
}

/// RNNoise speech denoiser. RNNoise works on fixed 480-sample frames at 48 kHz, so
/// samples are queued into a frame and the previous frame's result is played back,
/// which adds exactly one frame (10 ms) of latency. The dry signal is delayed the same
/// way so `amount` can blend between untouched and fully denoised audio.
final class Denoiser {
    static let frame = 480
    private let state: OpaquePointer
    private let input = UnsafeMutablePointer<Float>.allocate(capacity: frame)
    private let output = UnsafeMutablePointer<Float>.allocate(capacity: frame)
    private let dry = UnsafeMutablePointer<Float>.allocate(capacity: frame)
    private var index = 0

    var enabled = false
    var amount: Float = 1
    /// RNNoise only works at 48 kHz; the mic chain clears this at other rates.
    var available = true
    /// Highest voice probability since the meter last read it.
    var maxVoice: Float = 0

    var active: Bool { enabled && available }

    init() {
        state = rnnoise_create(nil)
        for p in [input, output, dry] { p.initialize(repeating: 0, count: Self.frame) }
    }

    @inline(__always)
    func process(_ x: Float) -> Float {
        guard active else { return x }
        let y = dry[index] + (output[index] / 32768 - dry[index]) * amount
        // RNNoise expects 16-bit sample scale.
        input[index] = x * 32768
        index += 1
        if index == Self.frame {
            let voice = rnnoise_process_frame(state, output, input)
            if voice > maxVoice { maxVoice = voice }
            for i in 0..<Self.frame { dry[i] = input[i] / 32768 }
            index = 0
        }
        return y
    }
}

/// Noise gate (downward expander with hold and hysteresis): attenuates by `rangeDB`
/// while the level stays below the threshold, so background noise disappears in pauses.
final class NoiseGate {
    var enabled = false
    var thresholdDB: Float = -50
    private var closedGain: Float = 0.03
    private var attackCoef: Float = 0
    private var releaseCoef: Float = 0
    private var holdSamples = 0
    private var holdCounter = 0
    private var gain: Float = 1
    private var isOpen = true
    private static let hysteresisDB: Float = 6

    /// Lowest gain since the meter last read it (1 = fully open).
    var minGain: Float = 1

    init() { setSampleRate(48000) }

    func configure(enabled: Bool, thresholdDB: Double, rangeDB: Double) {
        self.enabled = enabled
        self.thresholdDB = Float(thresholdDB)
        closedGain = Float(pow(10, min(rangeDB, 0) / 20))
    }

    func setSampleRate(_ rate: Double) {
        attackCoef = Float(exp(-1 / (0.002 * rate)))
        releaseCoef = Float(exp(-1 / (0.120 * rate)))
        holdSamples = Int(0.150 * rate)
    }

    @inline(__always)
    func process(_ x: Float) -> Float {
        guard enabled else { gain = 1; return x }
        let level = 20 * log10f(max(abs(x), 1e-6))
        if level > thresholdDB - (isOpen ? Self.hysteresisDB : 0) {
            isOpen = true
            holdCounter = holdSamples
        } else if holdCounter > 0 {
            holdCounter -= 1
        } else {
            isOpen = false
        }
        let target: Float = isOpen ? 1 : closedGain
        let coef = target > gain ? attackCoef : releaseCoef
        gain = coef * gain + (1 - coef) * target
        if gain < minGain { minGain = gain }
        return x * gain
    }
}

/// Single-producer/single-consumer ring that carries the processed microphone into
/// the system output for self-monitoring. The two IO threads run on different
/// clocks, so the reader drops back to `target` frames whenever it falls too far behind.
final class MonitorRing {
    static let size = 1 << 15
    private let buffer = UnsafeMutablePointer<Float>.allocate(capacity: size)
    private var writeIndex = 0
    private var readIndex = 0
    var active = false
    var gain: Float = 1
    var target = 1024

    init() { buffer.initialize(repeating: 0, count: Self.size) }

    @inline(__always)
    func write(_ x: Float) {
        guard active else { return }
        buffer[writeIndex & (Self.size - 1)] = x
        writeIndex &+= 1
    }

    @inline(__always)
    func read() -> Float {
        guard active else { return 0 }
        let fill = writeIndex &- readIndex
        if fill <= 0 { return 0 }
        if fill > target * 3 { readIndex = writeIndex &- target }
        let v = buffer[readIndex & (Self.size - 1)]
        readIndex &+= 1
        return v * gain
    }
}

let monitorRing = MonitorRing()
/// Sample rate of the running system chain (0 when stopped), and a hook the mic chain
/// uses to re-evaluate monitoring when the system chain starts or stops.
var systemChainRate: Double = 0
var onSystemChainChange: () -> Void = {}

/// EQ processor. Parameters are designed on the control thread into a staging
/// buffer and picked up by the render thread with a non-blocking try-lock.
final class EQProcessor {
    static let maxBands = 32
    static let spectrumSize = 4096

    private var lock = os_unfair_lock()
    private let staging = UnsafeMutablePointer<Biquad>.allocate(capacity: maxBands)
    private var stagingCount = 0
    private var stagingGain: Float = 1
    private var stagingBypass = false
    private var dirty = false

    // Render-thread state.
    private let active = UnsafeMutablePointer<Biquad>.allocate(capacity: maxBands)
    private let state = UnsafeMutablePointer<BandState>.allocate(capacity: maxBands)
    private var activeCount = 0
    private var targetGain: Float = 1
    private var currentGain: Float = 1
    private var bypass = false

    // Metering (written by render thread, read by the meter timer).
    var peakInL: Float = 0, peakInR: Float = 0, peakOutL: Float = 0, peakOutR: Float = 0
    var clipped = false
    let spectrum = UnsafeMutablePointer<Float>.allocate(capacity: spectrumSize)
    var spectrumWrite = 0

    private(set) var sampleRate: Double = 48000
    /// Optional dynamics stage applied after the filters (microphone chain).
    var compressor: Compressor?
    private var params: [BandParams] = []
    private var preampDB: Double = 0
    private var bypassParam = false

    init() {
        state.initialize(repeating: BandState(), count: Self.maxBands)
        active.initialize(repeating: Biquad(), count: Self.maxBands)
        staging.initialize(repeating: Biquad(), count: Self.maxBands)
        spectrum.initialize(repeating: 0, count: Self.spectrumSize)
    }

    func configure(bands: [BandParams], preampDB: Double, bypass: Bool) {
        params = bands
        self.preampDB = preampDB
        bypassParam = bypass
        publish()
    }

    func setSampleRate(_ rate: Double) {
        guard rate > 0 else { return }
        sampleRate = rate
        compressor?.setSampleRate(rate)
        publish()
    }

    private func publish() {
        let enabled = params.filter { $0.enabled }.prefix(Self.maxBands)
        os_unfair_lock_lock(&lock)
        for (i, band) in enabled.enumerated() {
            staging[i] = designBiquad(type: band.type, freq: band.freq, gainDB: band.gain, q: band.q, sampleRate: sampleRate)
        }
        stagingCount = enabled.count
        stagingGain = Float(pow(10, preampDB / 20))
        stagingBypass = bypassParam
        dirty = true
        os_unfair_lock_unlock(&lock)
    }

    func resetState() {
        os_unfair_lock_lock(&lock)
        state.update(repeating: BandState(), count: Self.maxBands)
        os_unfair_lock_unlock(&lock)
    }

    /// Called on the real-time IO thread.
    @inline(__always)
    func render(frames: Int, read: (Int) -> (Float, Float), write: (Int, Float, Float) -> Void) {
        if dirty, os_unfair_lock_trylock(&lock) {
            if stagingCount != activeCount {
                state.update(repeating: BandState(), count: Self.maxBands)
            }
            active.update(from: staging, count: stagingCount)
            activeCount = stagingCount
            targetGain = stagingGain
            bypass = stagingBypass
            dirty = false
            os_unfair_lock_unlock(&lock)
        }

        var pInL = peakInL, pInR = peakInR, pOutL = peakOutL, pOutR = peakOutR
        var clip = clipped
        var sw = spectrumWrite
        let count = activeCount

        for n in 0..<frames {
            let (inL, inR) = read(n)
            pInL = max(pInL, abs(inL)); pInR = max(pInR, abs(inR))

            var l = Double(inL), r = Double(inR)
            if !bypass {
                currentGain += (targetGain - currentGain) * 0.002
                l *= Double(currentGain); r *= Double(currentGain)
                for b in 0..<count {
                    let c = active[b]
                    let yl = c.b0 * l + state[b].z1L
                    state[b].z1L = c.b1 * l - c.a1 * yl + state[b].z2L
                    state[b].z2L = c.b2 * l - c.a2 * yl
                    l = yl
                    let yr = c.b0 * r + state[b].z1R
                    state[b].z1R = c.b1 * r - c.a1 * yr + state[b].z2R
                    state[b].z2R = c.b2 * r - c.a2 * yr
                    r = yr
                }
                if let comp = compressor {
                    let (cl, cr) = comp.process(Float(l), Float(r))
                    l = Double(cl); r = Double(cr)
                }
            }

            var outL = Float(l), outR = Float(r)
            if !outL.isFinite || !outR.isFinite {
                outL = 0; outR = 0
                state.update(repeating: BandState(), count: Self.maxBands)
            }
            if abs(outL) > 1 || abs(outR) > 1 { clip = true }
            outL = min(max(outL, -1), 1)
            outR = min(max(outR, -1), 1)
            pOutL = max(pOutL, abs(outL)); pOutR = max(pOutR, abs(outR))

            spectrum[sw] = (outL + outR) * 0.5
            sw = (sw + 1) & (Self.spectrumSize - 1)
            write(n, outL, outR)
        }

        peakInL = pInL; peakInR = pInR; peakOutL = pOutL; peakOutR = pOutR
        clipped = clip
        spectrumWrite = sw
    }
}

// MARK: - Spectrum analyser

final class SpectrumAnalyser {
    let log2n: vDSP_Length = 12
    let n = 4096
    let setup: FFTSetup
    var window: [Float]
    var samples: [Float]
    var real: [Float]
    var imag: [Float]
    var mags: [Float]
    let bandsPerOctave = 6.0

    init() {
        setup = vDSP_create_fftsetup(log2n, FFTRadix(kFFTRadix2))!
        window = [Float](repeating: 0, count: n)
        vDSP_hann_window(&window, vDSP_Length(n), Int32(vDSP_HANN_NORM))
        samples = [Float](repeating: 0, count: n)
        real = [Float](repeating: 0, count: n / 2)
        imag = [Float](repeating: 0, count: n / 2)
        mags = [Float](repeating: 0, count: n / 2)
    }

    /// Returns levels in dBFS for 1/6-octave bands from 20 Hz to 20 kHz.
    func analyse(_ eq: EQProcessor) -> [Double] {
        let end = eq.spectrumWrite
        for i in 0..<n {
            samples[i] = eq.spectrum[(end + i) & (EQProcessor.spectrumSize - 1)] * window[i]
        }
        real.withUnsafeMutableBufferPointer { rp in
            imag.withUnsafeMutableBufferPointer { ip in
                var split = DSPSplitComplex(realp: rp.baseAddress!, imagp: ip.baseAddress!)
                samples.withUnsafeBufferPointer { sp in
                    sp.baseAddress!.withMemoryRebound(to: DSPComplex.self, capacity: n / 2) {
                        vDSP_ctoz($0, 2, &split, 1, vDSP_Length(n / 2))
                    }
                }
                vDSP_fft_zrip(setup, &split, 1, log2n, FFTDirection(FFT_FORWARD))
                vDSP_zvmags(&split, 1, &mags, 1, vDSP_Length(n / 2))
            }
        }
        mags[0] = 0

        let sr = eq.sampleRate
        let binHz = sr / Double(n)
        let scale = Double(n) / 4 // Hann window halves the amplitude; zrip doubles it.
        var result: [Double] = []
        var lo = 20.0
        while lo < 20000 {
            let hi = lo * pow(2, 1 / bandsPerOctave)
            let b0 = max(1, Int(lo / binHz))
            let b1 = min(n / 2 - 1, max(b0, Int(hi / binHz)))
            var peak: Float = 0
            for b in b0...b1 { peak = max(peak, mags[b]) }
            let amp = sqrt(Double(peak)) / scale
            result.append(max(-120, 20 * log10(max(amp, 1e-9))))
            lo = hi
        }
        return result
    }
}

// MARK: - Engine

final class Engine {
    let eq = EQProcessor()
    let analyser = SpectrumAnalyser()
    let ioQueue = DispatchQueue(label: "com.eargasm.io", qos: .userInteractive)

    var tapID = AudioObjectID(kAudioObjectUnknown)
    var aggregateID = AudioObjectID(kAudioObjectUnknown)
    var procID: AudioDeviceIOProcID?
    var running = false
    var followDefault = true
    var requestedUID: String?
    var currentDevice: OutputDevice?
    var wantRunning = false
    var bufferFrames: UInt32 = 512

    func start(outputUID: String?, bufferFrames: UInt32? = nil) {
        if let frames = bufferFrames { self.bufferFrames = frames }
        wantRunning = true
        followDefault = (outputUID == nil)
        requestedUID = outputUID
        restart()
    }

    func restart() {
        stop(keepIntent: true)
        guard wantRunning else { return }

        let devices = outputDevices()
        var target: OutputDevice?
        if let uid = requestedUID {
            target = devices.first { $0.uid == uid }
            if target == nil {
                emitError("La salida seleccionada no está disponible; usando la salida del sistema.")
            }
        }
        if target == nil, let def = defaultOutputDevice() {
            target = devices.first { $0.id == def }
        }
        guard let device = target ?? devices.first else {
            emitError("No se encontró ningún dispositivo de salida.")
            emitStatus()
            return
        }

        do {
            try build(device: device)
            currentDevice = device
            running = true
        } catch let EngineError.failed(message, status) {
            emitError(message, status)
            teardown()
        } catch {
            emitError("\(error)")
            teardown()
        }
        emitStatus()
        systemChainRate = running ? eq.sampleRate : 0
        onSystemChainChange()
    }

    enum EngineError: Error { case failed(String, OSStatus) }

    private func check(_ status: OSStatus, _ message: String) throws {
        if status != noErr { throw EngineError.failed(message, status) }
    }

    private func build(device: OutputDevice) throws {
        var excluded: [AudioObjectID] = []
        let own = ownProcessObject()
        if own != kAudioObjectUnknown { excluded.append(own) }

        let tapDescription = CATapDescription(stereoGlobalTapButExcludeProcesses: excluded)
        tapDescription.uuid = UUID()
        tapDescription.name = "Eargasm Tap"
        tapDescription.isPrivate = true
        tapDescription.muteBehavior = .mutedWhenTapped

        var tap = AudioObjectID(kAudioObjectUnknown)
        try check(AudioHardwareCreateProcessTap(tapDescription, &tap),
                  "No se pudo crear el tap de audio del sistema. Concede el permiso de grabación de audio del sistema")
        tapID = tap

        let aggregateUID = "com.eargasm.aggregate.\(UUID().uuidString)"
        let description: [String: Any] = [
            kAudioAggregateDeviceNameKey: "Eargasm",
            kAudioAggregateDeviceUIDKey: aggregateUID,
            kAudioAggregateDeviceMainSubDeviceKey: device.uid,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceTapAutoStartKey: true,
            kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: device.uid]],
            kAudioAggregateDeviceTapListKey: [[
                kAudioSubTapDriftCompensationKey: true,
                kAudioSubTapUIDKey: tapDescription.uuid.uuidString,
            ]],
        ]
        var aggregate = AudioObjectID(kAudioObjectUnknown)
        try check(AudioHardwareCreateAggregateDevice(description as CFDictionary, &aggregate),
                  "No se pudo crear el dispositivo agregado")
        aggregateID = aggregate

        applyBufferSize()
        let rate = getValue(aggregate, kAudioDevicePropertyNominalSampleRate, initial: Float64(0)) ?? 48000
        eq.setSampleRate(rate)
        eq.resetState()

        let eq = self.eq
        var proc: AudioDeviceIOProcID?
        try check(AudioDeviceCreateIOProcIDWithBlock(&proc, aggregate, ioQueue) { _, inInput, _, outOutput, _ in
            Engine.process(eq: eq, ring: monitorRing, input: inInput, output: outOutput)
        }, "No se pudo crear el proceso de audio")
        procID = proc

        try check(AudioDeviceStart(aggregate, proc), "No se pudo iniciar el audio")

        // Keep the reported latency current when the buffer size or sample rate changes.
        for selector in [kAudioDevicePropertyBufferFrameSize, kAudioDevicePropertyNominalSampleRate] {
            var addr = address(selector)
            AudioObjectAddPropertyListenerBlock(aggregate, &addr, DispatchQueue.main) { [weak self] _, _ in
                guard let self, self.aggregateID == aggregate else { return }
                if let rate = getValue(aggregate, kAudioDevicePropertyNominalSampleRate, initial: Float64(0)), rate > 0 {
                    self.eq.setSampleRate(rate)
                    systemChainRate = rate
                }
                self.emitStatus()
                onSystemChainChange()
            }
        }
    }

    func setBufferSize(_ frames: UInt32) {
        bufferFrames = frames
        applyBufferSize()
    }

    /// Asks the aggregate for the requested IO buffer size, clamped to what the device allows.
    private func applyBufferSize() {
        guard aggregateID != kAudioObjectUnknown else { return }
        var frames = bufferFrames
        if let range = getValue(aggregateID, kAudioDevicePropertyBufferFrameSizeRange, initial: AudioValueRange()) {
            frames = UInt32(min(max(Double(frames), range.mMinimum), range.mMaximum))
        }
        var addr = address(kAudioDevicePropertyBufferFrameSize)
        let status = AudioObjectSetPropertyData(aggregateID, &addr, 0, nil, UInt32(MemoryLayout<UInt32>.size), &frames)
        if status != noErr { emitError("No se pudo cambiar el tamaño del búfer", status) }
    }

    /// Real-time render callback: tap buffers are at the end of the input list.
    static func process(eq: EQProcessor, ring: MonitorRing, input: UnsafePointer<AudioBufferList>, output: UnsafeMutablePointer<AudioBufferList>) {
        let inList = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: input))
        let outList = UnsafeMutableAudioBufferListPointer(output)
        guard outList.count > 0 else { return }

        for buffer in outList {
            if let data = buffer.mData { memset(data, 0, Int(buffer.mDataByteSize)) }
        }

        // Locate the tap's stereo audio.
        var inL: UnsafeMutablePointer<Float>?, inR: UnsafeMutablePointer<Float>?
        var inStride = 1, inFrames = 0
        if let last = inList.last, let data = last.mData, last.mNumberChannels >= 2 {
            inStride = Int(last.mNumberChannels)
            let p = data.assumingMemoryBound(to: Float.self)
            inL = p; inR = p + 1
            inFrames = Int(last.mDataByteSize) / (4 * inStride)
        } else if inList.count >= 2,
                  let a = inList[inList.count - 2].mData, let b = inList[inList.count - 1].mData {
            inL = a.assumingMemoryBound(to: Float.self)
            inR = b.assumingMemoryBound(to: Float.self)
            inFrames = Int(inList[inList.count - 1].mDataByteSize) / 4
        } else if let last = inList.last, let data = last.mData {
            inL = data.assumingMemoryBound(to: Float.self); inR = inL
            inFrames = Int(last.mDataByteSize) / 4
        }

        // Output: first buffer interleaved stereo, or two mono buffers, or mono.
        let first = outList[0]
        guard let outData = first.mData else { return }
        let outChannels = Int(first.mNumberChannels)
        let outBase = outData.assumingMemoryBound(to: Float.self)
        let outFrames = Int(first.mDataByteSize) / (4 * max(outChannels, 1))
        var outR: UnsafeMutablePointer<Float>?
        if outChannels == 1, outList.count >= 2, let d = outList[1].mData {
            outR = d.assumingMemoryBound(to: Float.self)
        }

        let frames = inL == nil ? outFrames : min(inFrames, outFrames)
        eq.render(frames: frames, read: { n in
            guard let l = inL, let r = inR else { return (0, 0) }
            return (l[n * inStride], r[n * inStride])
        }, write: { n, l0, r0 in
            // Self-monitoring of the microphone chain is mixed in after the EQ.
            let m = ring.read()
            let l = l0 + m, r = r0 + m
            if outChannels >= 2 {
                outBase[n * outChannels] = l
                outBase[n * outChannels + 1] = r
            } else if let right = outR {
                outBase[n] = l
                right[n] = r
            } else {
                outBase[n] = (l + r) * 0.5
            }
        })
    }

    func stop(keepIntent: Bool = false) {
        if !keepIntent { wantRunning = false }
        teardown()
        if !keepIntent {
            emitStatus()
            systemChainRate = 0
            onSystemChainChange()
        }
    }

    private func teardown() {
        if aggregateID != kAudioObjectUnknown {
            if let proc = procID {
                AudioDeviceStop(aggregateID, proc)
                AudioDeviceDestroyIOProcID(aggregateID, proc)
            }
            AudioHardwareDestroyAggregateDevice(aggregateID)
        }
        if tapID != kAudioObjectUnknown {
            AudioHardwareDestroyProcessTap(tapID)
        }
        procID = nil
        aggregateID = AudioObjectID(kAudioObjectUnknown)
        tapID = AudioObjectID(kAudioObjectUnknown)
        running = false
        currentDevice = nil
    }

    func emitStatus() {
        var status: [String: Any] = [
            "type": "status",
            "running": running,
            "followDefault": followDefault,
            "sampleRate": eq.sampleRate,
        ]
        if let d = currentDevice {
            status["outputUID"] = d.uid
            status["outputName"] = d.name
        }
        if running, aggregateID != kAudioObjectUnknown {
            // Added by the EQ path: capture side of the aggregate (tap latency + safety
            // offset) plus one extra IO buffer, since the processed audio is written one
            // cycle after it is read. The biquads themselves add no latency.
            let rate = eq.sampleRate
            let buffer = getValue(aggregateID, kAudioDevicePropertyBufferFrameSize, initial: UInt32(0)) ?? 0
            let input = ioLatencyFrames(aggregateID, kAudioObjectPropertyScopeInput)
            let output = ioLatencyFrames(aggregateID, kAudioObjectPropertyScopeOutput)
            let ms = { (frames: UInt32) in Double(frames) / rate * 1000 }
            status["latency"] = [
                "addedMs": ms(input + buffer),
                "outputMs": ms(output + buffer),
                "bufferFrames": Int(buffer),
                "bufferMs": ms(buffer),
                "captureMs": ms(input),
            ]
        }
        emit(status)
    }

    func emitDevices() {
        let def = defaultOutputDevice()
        let devices = outputDevices()
        let defIn = defaultInputDevice()
        let inputs = inputDevices()
        emit([
            "type": "devices",
            "devices": devices.map { ["uid": $0.uid, "name": $0.name, "channels": $0.channels] },
            "defaultUID": devices.first { $0.id == def }?.uid ?? NSNull(),
            "inputs": inputs.map { ["uid": $0.uid, "name": $0.name, "channels": $0.channels] },
            "defaultInputUID": inputs.first { $0.id == defIn }?.uid ?? NSNull(),
        ])
    }

    func emitMeters() {
        guard running else { return }
        emit([
            "type": "meters",
            "in": [Double(eq.peakInL), Double(eq.peakInR)],
            "out": [Double(eq.peakOutL), Double(eq.peakOutR)],
            "clip": eq.clipped,
            "spectrum": analyser.analyse(eq),
        ])
        eq.peakInL = 0; eq.peakInR = 0; eq.peakOutL = 0; eq.peakOutR = 0
        eq.clipped = false
    }

    // Device list and default-output changes.
    func installListeners() {
        var devicesAddr = address(kAudioHardwarePropertyDevices)
        AudioObjectAddPropertyListenerBlock(systemObject, &devicesAddr, DispatchQueue.main) { [weak self] _, _ in
            guard let self else { return }
            self.emitDevices()
            if self.wantRunning, let current = self.currentDevice,
               !outputDevices().contains(where: { $0.uid == current.uid }) {
                self.restart()
            }
        }
        var defaultAddr = address(kAudioHardwarePropertyDefaultOutputDevice)
        AudioObjectAddPropertyListenerBlock(systemObject, &defaultAddr, DispatchQueue.main) { [weak self] _, _ in
            guard let self else { return }
            self.emitDevices()
            if self.wantRunning, self.followDefault { self.restart() }
        }
    }
}

// MARK: - Microphone chain

/// Microphone -> input gain -> EQ -> compressor -> virtual cable (BlackHole), so other
/// apps can pick the cable as their microphone. Runs on its own private aggregate
/// (mic as clock master, cable drift-compensated).
final class MicEngine {
    let eq = EQProcessor()
    let comp = Compressor()
    let denoiser = Denoiser()
    let gate = NoiseGate()
    /// Raw microphone peak (before any processing), for the IN meter.
    var rawPeak: Float = 0
    let analyser = SpectrumAnalyser()
    let ioQueue = DispatchQueue(label: "com.eargasm.mic", qos: .userInteractive)

    var aggregateID = AudioObjectID(kAudioObjectUnknown)
    var procID: AudioDeviceIOProcID?
    var running = false
    var wantRunning = false
    var requestedInputUID: String?
    var requestedOutputUID: String?
    var inputDevice: OutputDevice?
    var outputDevice: OutputDevice?
    var bufferFrames: UInt32 = 256
    var monitorEnabled = false
    private var monitorWarned = false

    init() { eq.compressor = comp }

    func start(inputUID: String?, outputUID: String?, bufferFrames: UInt32?) {
        if let frames = bufferFrames { self.bufferFrames = frames }
        wantRunning = true
        requestedInputUID = inputUID
        requestedOutputUID = outputUID
        restart()
    }

    func restart() {
        stop(keepIntent: true)
        guard wantRunning else { return }

        let inputs = inputDevices()
        var input = requestedInputUID.flatMap { uid in inputs.first { $0.uid == uid } }
        if input == nil, let def = defaultInputDevice() { input = inputs.first { $0.id == def } }
        guard let mic = input ?? inputs.first else {
            emitError("No se encontró ningún micrófono.")
            emitStatus()
            return
        }

        let outputs = outputDevices()
        let cable = requestedOutputUID.flatMap { uid in outputs.first { $0.uid == uid } }
            ?? outputs.first { isVirtualCable($0.name) }
        guard let out = cable else {
            emitError("No se encontró BlackHole. Instálalo con: brew install --cask blackhole-2ch")
            emitStatus()
            return
        }
        guard out.uid != mic.uid else {
            emitError("El micrófono y el destino no pueden ser el mismo dispositivo.")
            emitStatus()
            return
        }

        do {
            try build(mic: mic, cable: out)
            inputDevice = mic
            outputDevice = out
            running = true
        } catch let Engine.EngineError.failed(message, status) {
            emitError(message, status)
            teardown()
        } catch {
            emitError("\(error)")
            teardown()
        }
        emitStatus()
        updateMonitor()
    }

    private func check(_ status: OSStatus, _ message: String) throws {
        if status != noErr { throw Engine.EngineError.failed(message, status) }
    }

    private func build(mic: OutputDevice, cable: OutputDevice) throws {
        let description: [String: Any] = [
            kAudioAggregateDeviceNameKey: "Eargasm Mic",
            kAudioAggregateDeviceUIDKey: "com.eargasm.mic.\(UUID().uuidString)",
            kAudioAggregateDeviceMainSubDeviceKey: mic.uid,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceSubDeviceListKey: [
                [kAudioSubDeviceUIDKey: mic.uid],
                [kAudioSubDeviceUIDKey: cable.uid, kAudioSubDeviceDriftCompensationKey: 1],
            ],
        ]
        var aggregate = AudioObjectID(kAudioObjectUnknown)
        try check(AudioHardwareCreateAggregateDevice(description as CFDictionary, &aggregate),
                  "No se pudo crear el dispositivo del micrófono")
        aggregateID = aggregate

        applyBufferSize()
        // RNNoise needs 48 kHz; ask for it (most mics support it) and fall back if refused.
        var wanted: Float64 = 48000
        var rateAddr = address(kAudioDevicePropertyNominalSampleRate)
        AudioObjectSetPropertyData(aggregate, &rateAddr, 0, nil, UInt32(MemoryLayout<Float64>.size), &wanted)
        let rate = getValue(aggregate, kAudioDevicePropertyNominalSampleRate, initial: Float64(0)) ?? 48000
        applySampleRate(rate)
        eq.resetState()

        // Sub-devices keep their order: the mic's streams come first in both lists, so
        // its first input stream is the voice and any outputs it has (a headset) are skipped.
        let skipOutputs = streamCount(mic.id, kAudioObjectPropertyScopeOutput)
        var proc: AudioDeviceIOProcID?
        try check(AudioDeviceCreateIOProcIDWithBlock(&proc, aggregate, ioQueue) { [unowned self] _, inInput, _, outOutput, _ in
            self.process(skipOutputs: skipOutputs, input: inInput, output: outOutput)
        }, "No se pudo crear el proceso del micrófono")
        procID = proc

        try check(AudioDeviceStart(aggregate, proc),
                  "No se pudo iniciar el micrófono. Concede el permiso de Micrófono a Eargasm")

        for selector in [kAudioDevicePropertyBufferFrameSize, kAudioDevicePropertyNominalSampleRate] {
            var addr = address(selector)
            AudioObjectAddPropertyListenerBlock(aggregate, &addr, DispatchQueue.main) { [weak self] _, _ in
                guard let self, self.aggregateID == aggregate else { return }
                if let rate = getValue(aggregate, kAudioDevicePropertyNominalSampleRate, initial: Float64(0)), rate > 0 {
                    self.applySampleRate(rate)
                }
                self.emitStatus()
                self.updateMonitor()
            }
        }
    }

    private func applySampleRate(_ rate: Double) {
        eq.setSampleRate(rate)
        gate.setSampleRate(rate)
        let wasAvailable = denoiser.available
        denoiser.available = abs(rate - 48000) < 1
        if denoiser.enabled && !denoiser.available && wasAvailable {
            emitError("La supresión de ruido necesita 48 kHz y este micrófono funciona a \(Int(rate)) Hz; queda desactivada.")
        }
    }

    func configureCleanup(denoise: Bool, amount: Double, gate gateOn: Bool, thresholdDB: Double, rangeDB: Double) {
        let wasActive = denoiser.active
        denoiser.enabled = denoise
        denoiser.amount = Float(min(max(amount, 0), 1))
        gate.configure(enabled: gateOn, thresholdDB: thresholdDB, rangeDB: rangeDB)
        if denoise && !denoiser.available && running {
            emitError("La supresión de ruido necesita 48 kHz y este micrófono no la admite.")
        }
        if wasActive != denoiser.active { emitStatus() }
    }

    /// Real-time callback: mic -> denoiser -> gate -> EQ/compressor -> cable (+ monitor).
    private func process(skipOutputs: Int, input: UnsafePointer<AudioBufferList>, output: UnsafeMutablePointer<AudioBufferList>) {
        let eq = self.eq, ring = monitorRing, denoiser = self.denoiser, gate = self.gate
        let inList = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: input))
        let outList = UnsafeMutableAudioBufferListPointer(output)
        for buffer in outList {
            if let data = buffer.mData { memset(data, 0, Int(buffer.mDataByteSize)) }
        }
        guard inList.count > 0, let inData = inList[0].mData, outList.count > skipOutputs else { return }

        let inChannels = max(Int(inList[0].mNumberChannels), 1)
        let src = inData.assumingMemoryBound(to: Float.self)
        let inFrames = Int(inList[0].mDataByteSize) / (4 * inChannels)
        let first = outList[skipOutputs]
        let outFrames = Int(first.mDataByteSize) / (4 * max(Int(first.mNumberChannels), 1))
        let frames = min(inFrames, outFrames)

        var peak = rawPeak
        eq.render(frames: frames, read: { n in
            let raw = src[n * inChannels]
            peak = max(peak, abs(raw))
            let x = gate.process(denoiser.process(raw))
            return (x, x)
        }, write: { n, l, _ in
            for b in skipOutputs..<outList.count {
                let buffer = outList[b]
                guard let data = buffer.mData else { continue }
                let channels = Int(buffer.mNumberChannels)
                let p = data.assumingMemoryBound(to: Float.self)
                for c in 0..<channels { p[n * channels + c] = l }
            }
            ring.write(l)
        })
        rawPeak = peak
    }

    func setBufferSize(_ frames: UInt32) {
        bufferFrames = frames
        applyBufferSize()
        updateMonitor()
    }

    private func applyBufferSize() {
        guard aggregateID != kAudioObjectUnknown else { return }
        var frames = bufferFrames
        if let range = getValue(aggregateID, kAudioDevicePropertyBufferFrameSizeRange, initial: AudioValueRange()) {
            frames = UInt32(min(max(Double(frames), range.mMinimum), range.mMaximum))
        }
        var addr = address(kAudioDevicePropertyBufferFrameSize)
        let status = AudioObjectSetPropertyData(aggregateID, &addr, 0, nil, UInt32(MemoryLayout<UInt32>.size), &frames)
        if status != noErr { emitError("No se pudo cambiar el tamaño del búfer del micrófono", status) }
    }

    func setMonitor(enabled: Bool, gainDB: Double) {
        monitorEnabled = enabled
        monitorRing.gain = Float(pow(10, gainDB / 20))
        monitorWarned = false
        updateMonitor()
    }

    /// Monitoring needs the system chain running at the same sample rate (no resampling).
    func updateMonitor() {
        let rateMatches = abs(systemChainRate - eq.sampleRate) < 1
        let wasActive = monitorRing.active
        monitorRing.target = Int(max(bufferFrames, 256)) * 2
        monitorRing.active = monitorEnabled && running && systemChainRate > 0 && rateMatches
        if monitorEnabled && running && !monitorRing.active && !monitorWarned {
            monitorWarned = true
            emitError(systemChainRate == 0
                ? "Para escucharte, activa también el ecualizador de Sistema."
                : "Para escucharte, el micrófono y la salida deben usar la misma frecuencia de muestreo.")
        }
        if wasActive != monitorRing.active { emitStatus() }
    }

    func stop(keepIntent: Bool = false) {
        if !keepIntent { wantRunning = false }
        teardown()
        updateMonitor()
        if !keepIntent { emitStatus() }
    }

    private func teardown() {
        if aggregateID != kAudioObjectUnknown {
            if let proc = procID {
                AudioDeviceStop(aggregateID, proc)
                AudioDeviceDestroyIOProcID(aggregateID, proc)
            }
            AudioHardwareDestroyAggregateDevice(aggregateID)
        }
        procID = nil
        aggregateID = AudioObjectID(kAudioObjectUnknown)
        running = false
        inputDevice = nil
        outputDevice = nil
    }

    func emitStatus() {
        var status: [String: Any] = [
            "type": "micStatus",
            "running": running,
            "sampleRate": eq.sampleRate,
            "monitoring": monitorRing.active,
        ]
        if let d = inputDevice { status["inputUID"] = d.uid; status["inputName"] = d.name }
        if let d = outputDevice { status["outputUID"] = d.uid; status["outputName"] = d.name }
        if running, aggregateID != kAudioObjectUnknown {
            // Mic capture latency + one IO buffer + the cable's output latency.
            let rate = eq.sampleRate
            let buffer = getValue(aggregateID, kAudioDevicePropertyBufferFrameSize, initial: UInt32(0)) ?? 0
            let input = ioLatencyFrames(aggregateID, kAudioObjectPropertyScopeInput)
            let output = ioLatencyFrames(aggregateID, kAudioObjectPropertyScopeOutput)
            let ms = { (frames: UInt32) in Double(frames) / rate * 1000 }
            let denoise = denoiser.active ? UInt32(Denoiser.frame) : 0
            status["latency"] = [
                "addedMs": ms(input + buffer + output + denoise),
                "bufferFrames": Int(buffer),
                "bufferMs": ms(buffer),
                "captureMs": ms(input),
                "outputMs": ms(output),
                "denoiseMs": ms(denoise),
            ]
        }
        status["denoiseAvailable"] = denoiser.available
        emit(status)
    }

    func emitMeters() {
        guard running else { return }
        emit([
            "type": "micMeters",
            "in": [Double(rawPeak), Double(rawPeak)],
            "gate": Double(20 * log10(max(gate.minGain, 1e-6))),
            "voice": Double(denoiser.maxVoice),
            "out": [Double(eq.peakOutL), Double(eq.peakOutR)],
            "gr": Double(comp.maxReductionDB),
            "clip": eq.clipped,
            "spectrum": analyser.analyse(eq),
        ])
        eq.peakInL = 0; eq.peakInR = 0; eq.peakOutL = 0; eq.peakOutR = 0
        eq.clipped = false
        comp.maxReductionDB = 0
        rawPeak = 0
        gate.minGain = 1
        denoiser.maxVoice = 0
    }

    func installListeners() {
        var devicesAddr = address(kAudioHardwarePropertyDevices)
        AudioObjectAddPropertyListenerBlock(systemObject, &devicesAddr, DispatchQueue.main) { [weak self] _, _ in
            guard let self, self.wantRunning else { return }
            let present = Set(allDeviceIDs().compactMap { getString($0, kAudioDevicePropertyDeviceUID) })
            let lost = [self.inputDevice, self.outputDevice].contains { d in d.map { !present.contains($0.uid) } ?? false }
            // Also retry when a stopped chain's devices (e.g. freshly installed BlackHole) appear.
            if lost || !self.running { self.restart() }
        }
        var defaultAddr = address(kAudioHardwarePropertyDefaultInputDevice)
        AudioObjectAddPropertyListenerBlock(systemObject, &defaultAddr, DispatchQueue.main) { [weak self] _, _ in
            guard let self else { return }
            engine.emitDevices()
            if self.wantRunning, self.requestedInputUID == nil { self.restart() }
        }
    }
}

// MARK: - Command handling

let engine = Engine()
let micEngine = MicEngine()
onSystemChainChange = { micEngine.updateMonitor() }

func bandParams(_ msg: [String: Any]) -> [BandParams] {
    (msg["bands"] as? [[String: Any]] ?? []).map { b in
        BandParams(type: b["type"] as? String ?? "peaking",
                   freq: (b["freq"] as? NSNumber)?.doubleValue ?? 1000,
                   gain: (b["gain"] as? NSNumber)?.doubleValue ?? 0,
                   q: (b["q"] as? NSNumber)?.doubleValue ?? 0.707,
                   enabled: b["enabled"] as? Bool ?? true)
    }
}

func number(_ msg: [String: Any], _ key: String, _ fallback: Double) -> Double {
    (msg[key] as? NSNumber)?.doubleValue ?? fallback
}

func handle(_ line: String) {
    guard let data = line.data(using: .utf8),
          let msg = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let cmd = msg["cmd"] as? String else { return }

    switch cmd {
    case "devices":
        engine.emitDevices()
    case "status":
        engine.emitStatus()
    case "start":
        engine.start(outputUID: msg["outputUID"] as? String,
                     bufferFrames: (msg["bufferFrames"] as? NSNumber)?.uint32Value)
    case "buffer":
        if let frames = (msg["frames"] as? NSNumber)?.uint32Value { engine.setBufferSize(frames) }
    case "stop":
        engine.stop()
    case "eq":
        engine.eq.configure(bands: bandParams(msg), preampDB: number(msg, "preamp", 0),
                            bypass: msg["bypass"] as? Bool ?? false)
    case "micStart":
        micEngine.start(inputUID: msg["inputUID"] as? String, outputUID: msg["outputUID"] as? String,
                        bufferFrames: (msg["bufferFrames"] as? NSNumber)?.uint32Value)
    case "micStop":
        micEngine.stop()
    case "micBuffer":
        if let frames = (msg["frames"] as? NSNumber)?.uint32Value { micEngine.setBufferSize(frames) }
    case "micEq":
        micEngine.eq.configure(bands: bandParams(msg), preampDB: number(msg, "preamp", 0),
                               bypass: msg["bypass"] as? Bool ?? false)
    case "micComp":
        micEngine.comp.configure(enabled: msg["enabled"] as? Bool ?? false,
                                 thresholdDB: number(msg, "threshold", -24), ratio: number(msg, "ratio", 3),
                                 attackMs: number(msg, "attack", 10), releaseMs: number(msg, "release", 150),
                                 kneeDB: number(msg, "knee", 6), makeupDB: number(msg, "makeup", 0))
    case "micClean":
        micEngine.configureCleanup(denoise: msg["denoise"] as? Bool ?? false, amount: number(msg, "amount", 1),
                                   gate: msg["gate"] as? Bool ?? false, thresholdDB: number(msg, "gateThreshold", -50),
                                   rangeDB: number(msg, "gateRange", -30))
    case "micMonitor":
        micEngine.setMonitor(enabled: msg["enabled"] as? Bool ?? false, gainDB: number(msg, "gain", 0))
    case "quit":
        engine.stop()
        micEngine.stop()
        exit(0)
    default:
        emitError("Comando desconocido: \(cmd)")
    }
}

func shutdown() {
    engine.stop()
    micEngine.stop()
    exit(0)
}

signal(SIGTERM, SIG_IGN)
signal(SIGINT, SIG_IGN)
let sigterm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
sigterm.setEventHandler(handler: shutdown)
sigterm.resume()
let sigint = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
sigint.setEventHandler(handler: shutdown)
sigint.resume()

Thread.detachNewThread {
    while let line = readLine() {
        DispatchQueue.main.async { handle(line) }
    }
    // stdin closed: the UI process went away.
    DispatchQueue.main.async { shutdown() }
}

let meterTimer = DispatchSource.makeTimerSource(queue: .main)
meterTimer.schedule(deadline: .now(), repeating: .milliseconds(40))
meterTimer.setEventHandler {
    engine.emitMeters()
    micEngine.emitMeters()
}
meterTimer.resume()

engine.installListeners()
micEngine.installListeners()
emit(["type": "ready", "pid": Int(getpid())])
engine.emitDevices()

dispatchMain()
