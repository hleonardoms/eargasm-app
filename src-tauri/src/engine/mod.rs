//! Eargasm audio engine.
//!
//! Captures all system audio through a Core Audio process tap (muted at the source),
//! runs it through a parametric EQ (cascaded RBJ biquads) and plays it on the chosen
//! output device through a private aggregate device.
//!
//! The engine runs on its own control thread. It takes the same JSON commands the UI
//! used to send over stdin and emits the same JSON events.

mod coreaudio;
mod dsp;
mod spectrum;

use std::ffi::c_void;
use std::ptr;
use std::sync::atomic::Ordering::Relaxed;
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use core_foundation::array::CFArray;
use core_foundation::base::{CFType, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::dictionary::CFDictionary;
use core_foundation::string::CFString;
use objc2::msg_send;
use objc2::rc::{Allocated, Retained};
use objc2::runtime::{AnyClass, AnyObject};
use objc2_foundation::{NSArray, NSNumber, NSString, NSUUID};
use serde_json::{json, Value};

use coreaudio::{self as ca, AudioBufferList, AudioObjectID, Device, IOProcID, OSStatus, UNKNOWN};
use dsp::{BandParams, Eq, EqShared};
use spectrum::SpectrumAnalyser;

// MARK: - Messages and events

pub enum Msg {
    /// A UI command (`{"cmd": ...}`).
    Command(Value),
    /// A system-object property changed (device list, default devices).
    SystemProperty(u32),
    /// The buffer size or sample rate of one of our aggregate devices changed.
    AggregateProperty(AudioObjectID),
    /// Stop everything and acknowledge.
    Quit(Sender<()>),
}

type Emitter = Box<dyn Fn(Value) + Send + Sync>;

static TX: OnceLock<Sender<Msg>> = OnceLock::new();
static EMIT: OnceLock<Emitter> = OnceLock::new();

fn emit(event: Value) {
    if let Some(emitter) = EMIT.get() {
        emitter(event);
    }
}

fn emit_error(message: &str, status: OSStatus) {
    let mut message = message.to_string();
    if status != ca::NO_ERR {
        message.push_str(&format!(" (OSStatus {status})"));
    }
    emit(json!({ "type": "error", "message": message }));
}

/// Starts the engine thread. `emitter` receives every event for the UI.
pub fn spawn(emitter: impl Fn(Value) + Send + Sync + 'static) -> Sender<Msg> {
    let (tx, rx) = channel();
    let _ = TX.set(tx.clone());
    let _ = EMIT.set(Box::new(emitter));
    std::thread::Builder::new()
        .name("eargasm-engine".into())
        .spawn(move || run(rx))
        .expect("no se pudo iniciar el hilo del motor");
    tx
}

const AGGREGATE_SELECTORS: [u32; 2] = [ca::DEVICE_BUFFER_FRAME_SIZE, ca::DEVICE_NOMINAL_SAMPLE_RATE];
const METER_INTERVAL: Duration = Duration::from_millis(40);

fn run(rx: Receiver<Msg>) {
    let mut engine = Engine::new();
    for selector in [ca::HW_DEVICES, ca::HW_DEFAULT_OUTPUT] {
        ca::add_listener(ca::SYSTEM_OBJECT, selector, system_listener);
    }
    emit(json!({ "type": "ready", "pid": std::process::id() }));
    emit_devices();

    let mut next_meters = Instant::now() + METER_INTERVAL;
    loop {
        let now = Instant::now();
        if now >= next_meters {
            engine.emit_meters();
            next_meters += METER_INTERVAL;
            if next_meters <= now {
                next_meters = now + METER_INTERVAL;
            }
        }
        match rx.recv_timeout(next_meters.saturating_duration_since(Instant::now())) {
            Ok(Msg::Command(cmd)) => engine.handle(&cmd),
            Ok(Msg::SystemProperty(selector)) => engine.on_system_property(selector),
            Ok(Msg::AggregateProperty(id)) => engine.on_aggregate_property(id),
            Ok(Msg::Quit(done)) => {
                engine.shutdown();
                let _ = done.send(());
                return;
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => {
                engine.shutdown();
                return;
            }
        }
    }
}

unsafe extern "C" fn system_listener(
    _object: AudioObjectID, count: u32, addresses: *const ca::PropertyAddress, _client: *mut c_void,
) -> OSStatus {
    if let Some(tx) = TX.get() {
        for addr in std::slice::from_raw_parts(addresses, count as usize) {
            let _ = tx.send(Msg::SystemProperty(addr.selector));
        }
    }
    ca::NO_ERR
}

unsafe extern "C" fn aggregate_listener(
    object: AudioObjectID, _count: u32, _addresses: *const ca::PropertyAddress, _client: *mut c_void,
) -> OSStatus {
    if let Some(tx) = TX.get() {
        let _ = tx.send(Msg::AggregateProperty(object));
    }
    ca::NO_ERR
}

// MARK: - Core Audio object creation

struct Failure(String, OSStatus);

fn check(status: OSStatus, message: &str) -> Result<(), Failure> {
    if status == ca::NO_ERR { Ok(()) } else { Err(Failure(message.to_string(), status)) }
}

fn new_uuid() -> String {
    NSUUID::new().UUIDString().to_string()
}

fn cf_str(s: &str) -> CFType {
    CFString::new(s).as_CFType()
}

fn cf_bool(b: bool) -> CFType {
    if b { CFBoolean::true_value() } else { CFBoolean::false_value() }.as_CFType()
}

fn cf_array(items: Vec<CFType>) -> CFType {
    CFArray::from_CFTypes(&items).as_CFType()
}

fn cf_dict(pairs: Vec<(&str, CFType)>) -> CFDictionary<CFType, CFType> {
    let pairs: Vec<(CFType, CFType)> = pairs.into_iter().map(|(k, v)| (cf_str(k), v)).collect();
    CFDictionary::from_CFType_pairs(&pairs)
}

fn create_aggregate(description: &CFDictionary<CFType, CFType>, message: &str) -> Result<AudioObjectID, Failure> {
    let mut device = UNKNOWN;
    let status = unsafe {
        ca::AudioHardwareCreateAggregateDevice(description.as_concrete_TypeRef() as *const c_void, &mut device)
    };
    check(status, message).map(|_| device)
}

/// Creates a private, muted-when-tapped stereo tap of every process except `excluded`.
/// Returns the tap object and its UUID.
fn create_tap(excluded: &[AudioObjectID]) -> Result<(AudioObjectID, String), Failure> {
    const MESSAGE: &str =
        "No se pudo crear el tap de audio del sistema. Concede el permiso de grabación de audio del sistema";
    let Some(class) = AnyClass::get(c"CATapDescription") else {
        return Err(Failure("La captura del audio del sistema requiere macOS 14.2 o posterior".into(), 0));
    };
    let numbers: Vec<Retained<NSNumber>> = excluded.iter().map(|&id| NSNumber::new_u32(id)).collect();
    let processes = NSArray::from_retained_slice(&numbers);
    let uuid = NSUUID::new();
    let name = NSString::from_str("Eargasm Tap");
    unsafe {
        let allocated: Allocated<AnyObject> = msg_send![class, alloc];
        let description: Option<Retained<AnyObject>> =
            msg_send![allocated, initStereoGlobalTapButExcludeProcesses: &*processes];
        let description = description.ok_or_else(|| Failure(MESSAGE.into(), 0))?;
        let _: () = msg_send![&*description, setUUID: &*uuid];
        let _: () = msg_send![&*description, setName: &*name];
        let _: () = msg_send![&*description, setPrivate: true];
        // CATapMutedWhenTapped: the source is silenced only while we read the tap.
        let _: () = msg_send![&*description, setMuteBehavior: 2isize];
        let mut tap = UNKNOWN;
        check(ca::AudioHardwareCreateProcessTap(Retained::as_ptr(&description) as *const c_void, &mut tap), MESSAGE)?;
        Ok((tap, uuid.UUIDString().to_string()))
    }
}

/// Stops and destroys an aggregate device with its IO proc and listeners.
fn destroy_aggregate(aggregate: AudioObjectID, proc_id: IOProcID) {
    if aggregate == UNKNOWN {
        return;
    }
    for selector in AGGREGATE_SELECTORS {
        ca::remove_listener(aggregate, selector, aggregate_listener);
    }
    unsafe {
        if !proc_id.is_null() {
            ca::AudioDeviceStop(aggregate, proc_id);
            ca::AudioDeviceDestroyIOProcID(aggregate, proc_id);
        }
        ca::AudioHardwareDestroyAggregateDevice(aggregate);
    }
}

fn device_json(d: &Device) -> Value {
    json!({ "uid": d.uid, "name": d.name, "channels": d.channels })
}

fn emit_devices() {
    let default_output = ca::default_output_device();
    let outputs = ca::output_devices();
    let default_uid = outputs.iter().find(|d| Some(d.id) == default_output).map(|d| d.uid.clone());
    emit(json!({
        "type": "devices",
        "devices": outputs.iter().map(device_json).collect::<Vec<_>>(),
        "defaultUID": default_uid,
    }))
}

fn frames_to_ms(frames: u32, rate: f64) -> f64 {
    frames as f64 / rate * 1000.0
}

// MARK: - System chain

/// What the system IO proc needs; owned by the proc while it exists.
struct SystemRt {
    eq: Arc<EqShared>,
}

struct SystemEngine {
    eq: Eq,
    analyser: SpectrumAnalyser,
    tap: AudioObjectID,
    aggregate: AudioObjectID,
    proc_id: IOProcID,
    rt: *mut SystemRt,
    running: bool,
    follow_default: bool,
    requested_uid: Option<String>,
    current: Option<Device>,
    want_running: bool,
    buffer_frames: u32,
}

impl SystemEngine {
    fn new() -> Self {
        Self {
            eq: Eq::new(),
            analyser: SpectrumAnalyser::new(),
            tap: UNKNOWN,
            aggregate: UNKNOWN,
            proc_id: ptr::null_mut(),
            rt: ptr::null_mut(),
            running: false,
            follow_default: true,
            requested_uid: None,
            current: None,
            want_running: false,
            buffer_frames: 512,
        }
    }

    fn start(&mut self, output_uid: Option<String>, buffer_frames: Option<u32>) {
        if let Some(frames) = buffer_frames {
            self.buffer_frames = frames;
        }
        self.want_running = true;
        self.follow_default = output_uid.is_none();
        self.requested_uid = output_uid;
        self.restart();
    }

    fn restart(&mut self) {
        self.stop(true);
        if !self.want_running {
            return;
        }
        let devices = ca::output_devices();
        let mut target = None;
        if let Some(uid) = &self.requested_uid {
            target = devices.iter().find(|d| &d.uid == uid).cloned();
            if target.is_none() {
                emit_error("La salida seleccionada no está disponible; usando la salida del sistema.", 0);
            }
        }
        if target.is_none() {
            if let Some(default) = ca::default_output_device() {
                target = devices.iter().find(|d| d.id == default).cloned();
            }
        }
        let Some(device) = target.or_else(|| devices.first().cloned()) else {
            emit_error("No se encontró ningún dispositivo de salida.", 0);
            self.emit_status();
            return;
        };

        match self.build(&device) {
            Ok(()) => {
                self.current = Some(device);
                self.running = true;
            }
            Err(Failure(message, status)) => {
                emit_error(&message, status);
                self.teardown();
            }
        }
        self.emit_status();
    }

    fn build(&mut self, device: &Device) -> Result<(), Failure> {
        let own = ca::own_process_object();
        let excluded: Vec<AudioObjectID> = if own != UNKNOWN { vec![own] } else { vec![] };
        let (tap, tap_uuid) = create_tap(&excluded)?;
        self.tap = tap;

        let description = cf_dict(vec![
            ("name", cf_str("Eargasm")),
            ("uid", cf_str(&format!("com.eargasm.aggregate.{}", new_uuid()))),
            ("master", cf_str(&device.uid)),
            ("private", cf_bool(true)),
            ("stacked", cf_bool(false)),
            ("tapautostart", cf_bool(true)),
            ("subdevices", cf_array(vec![cf_dict(vec![("uid", cf_str(&device.uid))]).as_CFType()])),
            ("taps", cf_array(vec![cf_dict(vec![("drift", cf_bool(true)), ("uid", cf_str(&tap_uuid))]).as_CFType()])),
        ]);
        self.aggregate = create_aggregate(&description, "No se pudo crear el dispositivo agregado")?;

        self.apply_buffer_size();
        let rate = ca::nominal_sample_rate(self.aggregate).unwrap_or(48000.0);
        self.eq.set_sample_rate(rate);
        self.eq.reset_state();

        self.rt = Box::into_raw(Box::new(SystemRt { eq: self.eq.shared.clone() }));
        let mut proc_id = ptr::null_mut();
        check(unsafe { ca::AudioDeviceCreateIOProcID(self.aggregate, system_io_proc, self.rt as *mut c_void, &mut proc_id) },
              "No se pudo crear el proceso de audio")?;
        self.proc_id = proc_id;
        check(unsafe { ca::AudioDeviceStart(self.aggregate, proc_id) }, "No se pudo iniciar el audio")?;

        // Keep the reported latency current when the buffer size or sample rate changes.
        for selector in AGGREGATE_SELECTORS {
            ca::add_listener(self.aggregate, selector, aggregate_listener);
        }
        Ok(())
    }

    fn set_buffer_size(&mut self, frames: u32) {
        self.buffer_frames = frames;
        self.apply_buffer_size();
    }

    fn apply_buffer_size(&self) {
        if self.aggregate == UNKNOWN {
            return;
        }
        let status = ca::set_buffer_frame_size(self.aggregate, self.buffer_frames);
        if status != ca::NO_ERR {
            emit_error("No se pudo cambiar el tamaño del búfer", status);
        }
    }

    fn on_aggregate_changed(&mut self) {
        if let Some(rate) = ca::nominal_sample_rate(self.aggregate).filter(|r| *r > 0.0) {
            self.eq.set_sample_rate(rate);
        }
        self.emit_status();
    }

    fn stop(&mut self, keep_intent: bool) {
        if !keep_intent {
            self.want_running = false;
        }
        self.teardown();
        if !keep_intent {
            self.emit_status();
        }
    }

    fn teardown(&mut self) {
        destroy_aggregate(self.aggregate, self.proc_id);
        if self.tap != UNKNOWN {
            unsafe { ca::AudioHardwareDestroyProcessTap(self.tap) };
        }
        if !self.rt.is_null() {
            // The IO proc is stopped and destroyed, so nothing uses it any more.
            drop(unsafe { Box::from_raw(self.rt) });
        }
        self.rt = ptr::null_mut();
        self.proc_id = ptr::null_mut();
        self.aggregate = UNKNOWN;
        self.tap = UNKNOWN;
        self.running = false;
        self.current = None;
    }

    fn emit_status(&self) {
        let rate = self.eq.sample_rate();
        let mut status = json!({
            "type": "status",
            "running": self.running,
            "followDefault": self.follow_default,
            "sampleRate": rate,
        });
        if let Some(d) = &self.current {
            status["outputUID"] = json!(d.uid);
            status["outputName"] = json!(d.name);
        }
        if self.running && self.aggregate != UNKNOWN {
            // Added by the EQ path: capture side of the aggregate (tap latency + safety
            // offset) plus one extra IO buffer, since the processed audio is written one
            // cycle after it is read. The biquads themselves add no latency.
            let buffer = ca::buffer_frame_size(self.aggregate);
            let input = ca::io_latency_frames(self.aggregate, ca::SCOPE_INPUT);
            let output = ca::io_latency_frames(self.aggregate, ca::SCOPE_OUTPUT);
            status["latency"] = json!({
                "addedMs": frames_to_ms(input + buffer, rate),
                "outputMs": frames_to_ms(output + buffer, rate),
                "bufferFrames": buffer,
                "bufferMs": frames_to_ms(buffer, rate),
                "captureMs": frames_to_ms(input, rate),
            });
        }
        emit(status);
    }

    fn emit_meters(&mut self) {
        if !self.running {
            return;
        }
        let eq = &self.eq.shared;
        emit(json!({
            "type": "meters",
            "in": [eq.peak_in[0].get(), eq.peak_in[1].get()],
            "out": [eq.peak_out[0].get(), eq.peak_out[1].get()],
            "clip": eq.clipped.load(Relaxed),
            "spectrum": self.analyser.analyse(eq),
        }));
        eq.reset_meters();
    }

    fn on_devices_changed(&mut self) {
        emit_devices();
        if self.want_running {
            if let Some(current) = &self.current {
                if !ca::output_devices().iter().any(|d| d.uid == current.uid) {
                    self.restart();
                }
            }
        }
    }

    fn on_default_output_changed(&mut self) {
        emit_devices();
        if self.want_running && self.follow_default {
            self.restart();
        }
    }
}

/// Real-time render callback: the tap's buffers are at the end of the input list.
unsafe extern "C" fn system_io_proc(
    _device: AudioObjectID, _now: *const c_void, input: *const AudioBufferList, _input_time: *const c_void,
    output: *mut AudioBufferList, _output_time: *const c_void, client: *mut c_void,
) -> OSStatus {
    let rt = &*(client as *const SystemRt);
    let in_list = ca::buffers(input);
    let out_list = ca::buffers(output);
    if out_list.is_empty() {
        return ca::NO_ERR;
    }
    for b in out_list {
        if !b.data.is_null() {
            ptr::write_bytes(b.data as *mut u8, 0, b.byte_size as usize);
        }
    }

    // Locate the tap's stereo audio.
    let (mut in_l, mut in_r): (*const f32, *const f32) = (ptr::null(), ptr::null());
    let (mut stride, mut in_frames) = (1usize, 0usize);
    let n = in_list.len();
    if n > 0 && !in_list[n - 1].data.is_null() && in_list[n - 1].channels >= 2 {
        let last = &in_list[n - 1];
        stride = last.channels as usize;
        in_l = last.data as *const f32;
        in_r = in_l.add(1);
        in_frames = last.byte_size as usize / (4 * stride);
    } else if n >= 2 && !in_list[n - 2].data.is_null() && !in_list[n - 1].data.is_null() {
        in_l = in_list[n - 2].data as *const f32;
        in_r = in_list[n - 1].data as *const f32;
        in_frames = in_list[n - 1].byte_size as usize / 4;
    } else if n > 0 && !in_list[n - 1].data.is_null() {
        in_l = in_list[n - 1].data as *const f32;
        in_r = in_l;
        in_frames = in_list[n - 1].byte_size as usize / 4;
    }

    // Output: first buffer interleaved stereo, or two mono buffers, or mono.
    let first = &out_list[0];
    if first.data.is_null() {
        return ca::NO_ERR;
    }
    let out_channels = first.channels as usize;
    let out = first.data as *mut f32;
    let out_frames = first.byte_size as usize / (4 * out_channels.max(1));
    let out_r: *mut f32 = if out_channels == 1 && out_list.len() >= 2 && !out_list[1].data.is_null() {
        out_list[1].data as *mut f32
    } else {
        ptr::null_mut()
    };

    let frames = if in_l.is_null() { out_frames } else { in_frames.min(out_frames) };
    rt.eq.render(
        frames,
        |i| if in_l.is_null() { (0.0, 0.0) } else { (*in_l.add(i * stride), *in_r.add(i * stride)) },
        |i, l, r| {
            if out_channels >= 2 {
                *out.add(i * out_channels) = l;
                *out.add(i * out_channels + 1) = r;
            } else if !out_r.is_null() {
                *out.add(i) = l;
                *out_r.add(i) = r;
            } else {
                *out.add(i) = (l + r) * 0.5;
            }
        },
    );
    ca::NO_ERR
}

// MARK: - Command handling

fn num(msg: &Value, key: &str, fallback: f64) -> f64 {
    msg[key].as_f64().unwrap_or(fallback)
}

fn flag(msg: &Value, key: &str, fallback: bool) -> bool {
    msg[key].as_bool().unwrap_or(fallback)
}

fn text(msg: &Value, key: &str) -> Option<String> {
    msg[key].as_str().map(str::to_string)
}

fn frames(msg: &Value, key: &str) -> Option<u32> {
    msg[key].as_f64().map(|f| f as u32)
}

fn band_params(msg: &Value) -> Vec<BandParams> {
    msg["bands"]
        .as_array()
        .map(|bands| {
            bands
                .iter()
                .map(|b| BandParams {
                    kind: b["type"].as_str().unwrap_or("peaking").to_string(),
                    freq: num(b, "freq", 1000.0),
                    gain: num(b, "gain", 0.0),
                    q: num(b, "q", 0.707),
                    enabled: flag(b, "enabled", true),
                })
                .collect()
        })
        .unwrap_or_default()
}

struct Engine {
    system: SystemEngine,
}

impl Engine {
    fn new() -> Self {
        Self { system: SystemEngine::new() }
    }

    fn handle(&mut self, msg: &Value) {
        let Some(cmd) = msg["cmd"].as_str() else { return };
        match cmd {
            "devices" => emit_devices(),
            "status" => self.system.emit_status(),
            "start" => self.system.start(text(msg, "outputUID"), frames(msg, "bufferFrames")),
            "buffer" => {
                if let Some(f) = frames(msg, "frames") {
                    self.system.set_buffer_size(f);
                }
            }
            "stop" => self.system.stop(false),
            "eq" => self.system.eq.configure(band_params(msg), num(msg, "preamp", 0.0), flag(msg, "bypass", false)),
            "quit" => self.shutdown(),
            other => emit_error(&format!("Comando desconocido: {other}"), 0),
        }
    }

    fn on_system_property(&mut self, selector: u32) {
        match selector {
            ca::HW_DEVICES => self.system.on_devices_changed(),
            ca::HW_DEFAULT_OUTPUT => self.system.on_default_output_changed(),
            _ => {}
        }
    }

    fn on_aggregate_property(&mut self, id: AudioObjectID) {
        if id != UNKNOWN && id == self.system.aggregate {
            self.system.on_aggregate_changed();
        }
    }

    fn emit_meters(&mut self) {
        self.system.emit_meters();
    }

    fn shutdown(&mut self) {
        self.system.stop(false);
    }
}
