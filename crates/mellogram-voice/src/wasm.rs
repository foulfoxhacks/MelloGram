//! Plain WebAssembly exports for the web client (no wasm-bindgen): the
//! caller allocates input with `mg_alloc`, calls `mg_webm_to_ogg`, reads the
//! result through `mg_out_ptr`/`mg_out_len`, then frees both.

use std::cell::RefCell;

thread_local! {
    static OUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

fn set_out(bytes: Vec<u8>) {
    OUT.with(|o| *o.borrow_mut() = bytes);
}

#[no_mangle]
pub extern "C" fn mg_alloc(len: usize) -> *mut u8 {
    let mut buf = vec![0u8; len].into_boxed_slice();
    let ptr = buf.as_mut_ptr();
    std::mem::forget(buf);
    ptr
}

/// # Safety
/// `ptr`/`len` must come from one `mg_alloc` call.
#[no_mangle]
pub unsafe extern "C" fn mg_free(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)));
    }
}

#[no_mangle]
pub extern "C" fn mg_out_ptr() -> *const u8 {
    OUT.with(|o| o.borrow().as_ptr())
}

#[no_mangle]
pub extern "C" fn mg_out_len() -> usize {
    OUT.with(|o| o.borrow().len())
}

/// Converts WebM at `ptr`/`len`. Returns the duration in seconds (> 0), or
/// 0 on failure with the error text as the output.
///
/// # Safety
/// `ptr`/`len` must describe memory from `mg_alloc`.
#[no_mangle]
pub unsafe extern "C" fn mg_webm_to_ogg(ptr: *const u8, len: usize) -> u32 {
    let input = std::slice::from_raw_parts(ptr, len);
    match crate::webm_to_ogg(input) {
        Ok(note) => {
            set_out(note.ogg);
            note.duration
        }
        Err(e) => {
            set_out(e.to_string().into_bytes());
            0
        }
    }
}

/// Packs `count` f32 levels at `ptr` into Telegram's 63-byte waveform (output).
///
/// # Safety
/// `ptr` must point to `count` f32 values inside memory from `mg_alloc`.
#[no_mangle]
pub unsafe extern "C" fn mg_pack_waveform(ptr: *const f32, count: usize) {
    let levels = std::slice::from_raw_parts(ptr, count);
    set_out(crate::pack_waveform(levels));
}
