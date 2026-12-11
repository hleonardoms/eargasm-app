//! Minimal Core Audio HAL bindings and helpers.

use std::ffi::c_void;
use std::ptr;

use core_foundation::base::TCFType;
use core_foundation::string::{CFString, CFStringRef};

pub type AudioObjectID = u32;
pub type OSStatus = i32;
/// `AudioDeviceIOProcID` is an opaque function pointer.
pub type IOProcID = *mut c_void;

pub const NO_ERR: OSStatus = 0;
pub const UNKNOWN: AudioObjectID = 0;
pub const SYSTEM_OBJECT: AudioObjectID = 1;

const fn fourcc(s: &[u8; 4]) -> u32 {
    (s[0] as u32) << 24 | (s[1] as u32) << 16 | (s[2] as u32) << 8 | s[3] as u32
}

pub const SCOPE_GLOBAL: u32 = fourcc(b"glob");
pub const SCOPE_INPUT: u32 = fourcc(b"inpt");
pub const SCOPE_OUTPUT: u32 = fourcc(b"outp");
const ELEMENT_MAIN: u32 = 0;

pub const HW_DEVICES: u32 = fourcc(b"dev#");
pub const HW_DEFAULT_OUTPUT: u32 = fourcc(b"dOut");
const HW_PID_TO_PROCESS: u32 = fourcc(b"id2p");
const OBJECT_NAME: u32 = fourcc(b"lnam");
const DEVICE_UID: u32 = fourcc(b"uid ");
const DEVICE_STREAM_CONFIGURATION: u32 = fourcc(b"slay");
const DEVICE_STREAMS: u32 = fourcc(b"stm#");
const DEVICE_LATENCY: u32 = fourcc(b"ltnc");
const DEVICE_SAFETY_OFFSET: u32 = fourcc(b"saft");
const STREAM_LATENCY: u32 = fourcc(b"ltnc");
pub const DEVICE_NOMINAL_SAMPLE_RATE: u32 = fourcc(b"nsrt");
pub const DEVICE_BUFFER_FRAME_SIZE: u32 = fourcc(b"fsiz");
const DEVICE_BUFFER_FRAME_SIZE_RANGE: u32 = fourcc(b"fsz#");

#[repr(C)]
#[derive(Clone, Copy)]
pub struct PropertyAddress {
    pub selector: u32,
    pub scope: u32,
    pub element: u32,
}

#[repr(C)]
pub struct AudioBuffer {
    pub channels: u32,
    pub byte_size: u32,
    pub data: *mut c_void,
}

#[repr(C)]
pub struct AudioBufferList {
    pub count: u32,
    pub buffers: [AudioBuffer; 1],
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct AudioValueRange {
    pub minimum: f64,
    pub maximum: f64,
}

pub type IOProc = unsafe extern "C" fn(
    device: AudioObjectID,
    now: *const c_void,
    input: *const AudioBufferList,
    input_time: *const c_void,
    output: *mut AudioBufferList,
    output_time: *const c_void,
    client: *mut c_void,
) -> OSStatus;

pub type ListenerProc = unsafe extern "C" fn(
    object: AudioObjectID,
    count: u32,
    addresses: *const PropertyAddress,
    client: *mut c_void,
) -> OSStatus;

#[link(name = "CoreAudio", kind = "framework")]
extern "C" {
    fn AudioObjectGetPropertyDataSize(
        object: AudioObjectID, address: *const PropertyAddress, qualifier_size: u32,
        qualifier: *const c_void, size: *mut u32,
    ) -> OSStatus;
    fn AudioObjectGetPropertyData(
        object: AudioObjectID, address: *const PropertyAddress, qualifier_size: u32,
        qualifier: *const c_void, size: *mut u32, data: *mut c_void,
    ) -> OSStatus;
    fn AudioObjectSetPropertyData(
        object: AudioObjectID, address: *const PropertyAddress, qualifier_size: u32,
        qualifier: *const c_void, size: u32, data: *const c_void,
    ) -> OSStatus;
    fn AudioObjectAddPropertyListener(
        object: AudioObjectID, address: *const PropertyAddress, listener: ListenerProc, client: *mut c_void,
    ) -> OSStatus;
    fn AudioObjectRemovePropertyListener(
        object: AudioObjectID, address: *const PropertyAddress, listener: ListenerProc, client: *mut c_void,
    ) -> OSStatus;

    /// `description` is a `CATapDescription *`.
    pub fn AudioHardwareCreateProcessTap(description: *const c_void, tap: *mut AudioObjectID) -> OSStatus;
    pub fn AudioHardwareDestroyProcessTap(tap: AudioObjectID) -> OSStatus;
    /// `description` is a `CFDictionaryRef`.
    pub fn AudioHardwareCreateAggregateDevice(description: *const c_void, device: *mut AudioObjectID) -> OSStatus;
    pub fn AudioHardwareDestroyAggregateDevice(device: AudioObjectID) -> OSStatus;

    pub fn AudioDeviceCreateIOProcID(
        device: AudioObjectID, proc_: IOProc, client: *mut c_void, proc_id: *mut IOProcID,
    ) -> OSStatus;
    pub fn AudioDeviceDestroyIOProcID(device: AudioObjectID, proc_id: IOProcID) -> OSStatus;
    pub fn AudioDeviceStart(device: AudioObjectID, proc_id: IOProcID) -> OSStatus;
    pub fn AudioDeviceStop(device: AudioObjectID, proc_id: IOProcID) -> OSStatus;
}

pub fn address(selector: u32, scope: u32) -> PropertyAddress {
    PropertyAddress { selector, scope, element: ELEMENT_MAIN }
}

pub fn get_value<T: Copy>(object: AudioObjectID, selector: u32, scope: u32, initial: T) -> Option<T> {
    let addr = address(selector, scope);
    let mut value = initial;
    let mut size = std::mem::size_of::<T>() as u32;
    let status = unsafe {
        AudioObjectGetPropertyData(object, &addr, 0, ptr::null(), &mut size, &mut value as *mut T as *mut c_void)
    };
    (status == NO_ERR).then_some(value)
}

pub fn set_value<T: Copy>(object: AudioObjectID, selector: u32, value: T) -> OSStatus {
    let addr = address(selector, SCOPE_GLOBAL);
    unsafe {
        AudioObjectSetPropertyData(object, &addr, 0, ptr::null(), std::mem::size_of::<T>() as u32,
                                   &value as *const T as *const c_void)
    }
}

pub fn get_string(object: AudioObjectID, selector: u32) -> Option<String> {
    let value: CFStringRef = get_value(object, selector, SCOPE_GLOBAL, ptr::null())?;
    if value.is_null() {
        return None;
    }
    Some(unsafe { CFString::wrap_under_create_rule(value) }.to_string())
}

/// Reads a variable-length property into 8-byte aligned storage.
fn get_bytes(object: AudioObjectID, selector: u32, scope: u32) -> Option<(Vec<u64>, usize)> {
    let addr = address(selector, scope);
    let mut size = 0u32;
    if unsafe { AudioObjectGetPropertyDataSize(object, &addr, 0, ptr::null(), &mut size) } != NO_ERR || size == 0 {
        return None;
    }
    let mut storage = vec![0u64; (size as usize).div_ceil(8)];
    let status = unsafe {
        AudioObjectGetPropertyData(object, &addr, 0, ptr::null(), &mut size, storage.as_mut_ptr() as *mut c_void)
    };
    (status == NO_ERR).then_some((storage, size as usize))
}

fn get_ids(object: AudioObjectID, selector: u32, scope: u32) -> Vec<AudioObjectID> {
    let Some((storage, size)) = get_bytes(object, selector, scope) else { return Vec::new() };
    let count = size / std::mem::size_of::<AudioObjectID>();
    unsafe { std::slice::from_raw_parts(storage.as_ptr() as *const AudioObjectID, count) }.to_vec()
}

pub fn all_device_ids() -> Vec<AudioObjectID> {
    get_ids(SYSTEM_OBJECT, HW_DEVICES, SCOPE_GLOBAL)
}

pub fn channel_count(device: AudioObjectID, scope: u32) -> usize {
    let Some((storage, _)) = get_bytes(device, DEVICE_STREAM_CONFIGURATION, scope) else { return 0 };
    unsafe { buffers(storage.as_ptr() as *const AudioBufferList) }
        .iter()
        .map(|b| b.channels as usize)
        .sum()
}

pub fn default_output_device() -> Option<AudioObjectID> {
    get_value(SYSTEM_OBJECT, HW_DEFAULT_OUTPUT, SCOPE_GLOBAL, UNKNOWN)
}

pub fn nominal_sample_rate(device: AudioObjectID) -> Option<f64> {
    get_value(device, DEVICE_NOMINAL_SAMPLE_RATE, SCOPE_GLOBAL, 0f64)
}

pub fn buffer_frame_size(device: AudioObjectID) -> u32 {
    get_value(device, DEVICE_BUFFER_FRAME_SIZE, SCOPE_GLOBAL, 0u32).unwrap_or(0)
}

/// Requests an IO buffer size, clamped to what the device allows.
pub fn set_buffer_frame_size(device: AudioObjectID, frames: u32) -> OSStatus {
    let mut frames = frames;
    if let Some(range) = get_value(device, DEVICE_BUFFER_FRAME_SIZE_RANGE, SCOPE_GLOBAL, AudioValueRange::default()) {
        frames = (frames as f64).max(range.minimum).min(range.maximum) as u32;
    }
    set_value(device, DEVICE_BUFFER_FRAME_SIZE, frames)
}

#[derive(Clone, Debug)]
pub struct Device {
    pub id: AudioObjectID,
    pub uid: String,
    pub name: String,
    pub channels: usize,
}

fn devices(scope: u32) -> Vec<Device> {
    all_device_ids()
        .into_iter()
        .filter_map(|id| {
            let channels = channel_count(id, scope);
            if channels == 0 {
                return None;
            }
            let uid = get_string(id, DEVICE_UID)?;
            let name = get_string(id, OBJECT_NAME)?;
            (!uid.starts_with("com.eargasm.")).then_some(Device { id, uid, name, channels })
        })
        .collect()
}

pub fn output_devices() -> Vec<Device> {
    devices(SCOPE_OUTPUT)
}

/// Device + safety offset + first stream latency, in frames, for one direction.
pub fn io_latency_frames(device: AudioObjectID, scope: u32) -> u32 {
    let latency = get_value(device, DEVICE_LATENCY, scope, 0u32).unwrap_or(0);
    let safety = get_value(device, DEVICE_SAFETY_OFFSET, scope, 0u32).unwrap_or(0);
    let stream = get_ids(device, DEVICE_STREAMS, scope)
        .first()
        .and_then(|&s| get_value(s, STREAM_LATENCY, SCOPE_GLOBAL, 0u32))
        .unwrap_or(0);
    latency + safety + stream
}

pub fn own_process_object() -> AudioObjectID {
    let addr = address(HW_PID_TO_PROCESS, SCOPE_GLOBAL);
    let pid: i32 = std::process::id() as i32;
    let mut object = UNKNOWN;
    let mut size = std::mem::size_of::<AudioObjectID>() as u32;
    unsafe {
        AudioObjectGetPropertyData(SYSTEM_OBJECT, &addr, std::mem::size_of::<i32>() as u32,
                                   &pid as *const i32 as *const c_void, &mut size,
                                   &mut object as *mut AudioObjectID as *mut c_void);
    }
    object
}

pub fn add_listener(object: AudioObjectID, selector: u32, listener: ListenerProc) {
    let addr = address(selector, SCOPE_GLOBAL);
    unsafe { AudioObjectAddPropertyListener(object, &addr, listener, ptr::null_mut()) };
}

pub fn remove_listener(object: AudioObjectID, selector: u32, listener: ListenerProc) {
    let addr = address(selector, SCOPE_GLOBAL);
    unsafe { AudioObjectRemovePropertyListener(object, &addr, listener, ptr::null_mut()) };
}

/// The buffers of an `AudioBufferList` (empty for a null list).
///
/// # Safety
/// `list` must be null or point to a valid buffer list that outlives the slice.
pub unsafe fn buffers<'a>(list: *const AudioBufferList) -> &'a [AudioBuffer] {
    if list.is_null() {
        return &[];
    }
    let first = ptr::addr_of!((*list).buffers) as *const AudioBuffer;
    std::slice::from_raw_parts(first, (*list).count as usize)
}
