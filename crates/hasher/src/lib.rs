//! BLAKE3 hasher for the browser (`wasm32-unknown-unknown`), exposed through a raw C ABI.
//!
//! Exports: `memory`, `alloc(len) -> ptr`, `dealloc(ptr, len)`, `hash(ptr, len, out)`.
//! Pointers are 32-bit offsets into linear memory.

use std::alloc::Layout;

const ALIGN: usize = 16;

fn layout(len: u32) -> Option<Layout> {
    Layout::from_size_align((len as usize).max(1), ALIGN).ok()
}

/// Allocates `len` bytes in linear memory and returns the pointer (0 on failure).
#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: u32) -> u32 {
    match layout(len) {
        // SAFETY: the layout has a non-zero size.
        Some(layout) => unsafe { std::alloc::alloc(layout) as usize as u32 },
        None => 0,
    }
}

/// Frees a buffer previously returned by `alloc(len)`.
#[unsafe(no_mangle)]
pub extern "C" fn dealloc(ptr: u32, len: u32) {
    if ptr == 0 {
        return;
    }
    if let Some(layout) = layout(len) {
        // SAFETY: `ptr` was returned by `alloc` with the same `len`, hence the same layout.
        unsafe { std::alloc::dealloc(ptr as usize as *mut u8, layout) }
    }
}

/// Writes the 32-byte BLAKE3 digest of `[ptr, ptr + len)` to `out`.
#[unsafe(no_mangle)]
pub extern "C" fn hash(ptr: u32, len: u32, out: u32) {
    let input: &[u8] = if len == 0 {
        &[]
    } else {
        // SAFETY: the caller guarantees `[ptr, ptr + len)` lies inside a live allocation.
        unsafe { std::slice::from_raw_parts(ptr as usize as *const u8, len as usize) }
    };
    let digest = blake3::hash(input);
    // SAFETY: the caller guarantees `out` points to 32 writable bytes not overlapping the input.
    unsafe {
        std::ptr::copy_nonoverlapping(digest.as_bytes().as_ptr(), out as usize as *mut u8, blake3::OUT_LEN);
    }
}
