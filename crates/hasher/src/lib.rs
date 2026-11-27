//! BLAKE3 + MD5 + SHA-256 hasher for the browser (`wasm32-unknown-unknown`), exposed through a raw C ABI.
//!
//! Exports:
//! - `memory`
//! - `alloc(len) -> ptr`, `dealloc(ptr, len)`
//! - `hash(ptr, len, out)`: 32-byte BLAKE3 digest (root hash, chunk hash)
//! - `hash2(ptr, len, out)`: 48 bytes = BLAKE3 (32) ‖ MD5 (16) of the same buffer, in one pass
//!   (chunk hash + the part MD5 object stores check as `Content-MD5`)
//! - `sha256_new() -> handle`, `sha256_update(handle, ptr, len)`, `sha256_finish(handle, out)`,
//!   `sha256_free(handle)`: streaming SHA-256 (whole-file checksum). `finish` writes 32 bytes and
//!   leaves the handle allocated (finishing again yields the digest of empty input); `free` releases it.
//!
//! Pointers and handles are 32-bit offsets into linear memory; 0 means failure / no handle.

use md5::Md5;
use sha2::{Digest, Sha256};
use std::alloc::Layout;

const ALIGN: usize = 16;
/// `hash2` feeds both hashers block by block so each block is read while it is still in cache.
const BLOCK: usize = 64 * 1024;

fn layout(len: u32) -> Option<Layout> {
    Layout::from_size_align((len as usize).max(1), ALIGN).ok()
}

/// # Safety
/// `[ptr, ptr + len)` must lie inside a live allocation (any pointer is fine when `len == 0`).
unsafe fn input<'a>(ptr: u32, len: u32) -> &'a [u8] {
    if len == 0 {
        &[]
    } else {
        // SAFETY: guaranteed by the caller.
        unsafe { std::slice::from_raw_parts(ptr as usize as *const u8, len as usize) }
    }
}

/// # Safety
/// `out` must point to `bytes.len()` writable bytes that do not overlap `bytes`.
unsafe fn write_out(bytes: &[u8], out: u32) {
    // SAFETY: guaranteed by the caller.
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), out as usize as *mut u8, bytes.len()) }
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
    // SAFETY: the caller passes a live input range and 32 writable, non-overlapping output bytes.
    unsafe {
        let digest = blake3::hash(input(ptr, len));
        write_out(digest.as_bytes(), out);
    }
}

/// Writes 48 bytes to `out`: the BLAKE3 digest of `[ptr, ptr + len)` followed by its MD5.
#[unsafe(no_mangle)]
pub extern "C" fn hash2(ptr: u32, len: u32, out: u32) {
    // SAFETY: the caller passes a live input range.
    let data = unsafe { input(ptr, len) };
    let mut b3 = blake3::Hasher::new();
    let mut md5 = Md5::new();
    for block in data.chunks(BLOCK) {
        b3.update(block);
        md5.update(block);
    }
    let mut both = [0u8; 48];
    both[..32].copy_from_slice(b3.finalize().as_bytes());
    both[32..].copy_from_slice(&md5.finalize());
    // SAFETY: the caller passes 48 writable output bytes that do not overlap the input.
    unsafe { write_out(&both, out) }
}

/// Starts a streaming SHA-256; returns a handle (0 on allocation failure).
#[unsafe(no_mangle)]
pub extern "C" fn sha256_new() -> u32 {
    Box::into_raw(Box::new(Some(Sha256::new()))) as usize as u32
}

/// Feeds `[ptr, ptr + len)` into the streaming SHA-256 `handle`.
#[unsafe(no_mangle)]
pub extern "C" fn sha256_update(handle: u32, ptr: u32, len: u32) {
    if handle == 0 {
        return;
    }
    // SAFETY: `handle` came from `sha256_new` and was not freed; the input range is live.
    unsafe {
        let state = &mut *(handle as usize as *mut Option<Sha256>);
        state.get_or_insert_with(Sha256::new).update(input(ptr, len));
    }
}

/// Writes the 32-byte SHA-256 of everything fed to `handle` to `out`. The handle stays allocated
/// (and restarts empty); release it with `sha256_free`.
#[unsafe(no_mangle)]
pub extern "C" fn sha256_finish(handle: u32, out: u32) {
    if handle == 0 {
        return;
    }
    // SAFETY: `handle` came from `sha256_new` and was not freed; `out` has 32 writable bytes.
    unsafe {
        let state = &mut *(handle as usize as *mut Option<Sha256>);
        let digest = state.take().unwrap_or_default().finalize();
        write_out(&digest, out);
    }
}

/// Releases a streaming SHA-256 handle.
#[unsafe(no_mangle)]
pub extern "C" fn sha256_free(handle: u32) {
    if handle == 0 {
        return;
    }
    // SAFETY: `handle` came from `sha256_new` (a leaked `Box<Option<Sha256>>`) and is freed once.
    unsafe { drop(Box::from_raw(handle as usize as *mut Option<Sha256>)) }
}
