//! Thin dynamic FFI to `libgtk-4.so.1` (GDK X11 backend symbols) and `libX11.so.6`.
//! Loading `libX11.so.6` via `dlopen` keeps DeepBot runnable on pure-Wayland systems that do
//! not install X11 client libraries, degrading cleanly to `wayland_without_xwayland`.

use std::ffi::{CString, c_char, c_int, c_long, c_uchar, c_uint, c_ulong, c_void};
use std::ptr;
use std::sync::OnceLock;

use gtk4::gdk::prelude::DisplayExt;
use gtk4::{gdk, glib, glib::prelude::ObjectExt, glib::translate::{FromGlib, ToGlibPtr}};

use super::geometry::Rect;

const RTLD_LAZY: c_int = 0x1;
const RTLD_LOCAL: c_int = 0x0;
const RTLD_DEFAULT: *mut c_void = ptr::null_mut();

const XA_ATOM: c_ulong = 4;
const XA_CARDINAL: c_ulong = 6;
const XA_STRING: c_ulong = 31;
const XA_WINDOW: c_ulong = 33;
const WM_NORMAL_STATE: c_long = 1;
const PET_WINDOW_TITLE: &str = "DeepBot Pet";
const PROP_MODE_REPLACE: c_int = 0;
const CLIENT_MESSAGE: c_int = 33;
const SUBSTRUCTURE_NOTIFY_MASK: c_long = 1 << 19;
const SUBSTRUCTURE_REDIRECT_MASK: c_long = 1 << 20;
const PROPERTY_CHANGE_MASK: c_long = 1 << 22;
const NET_WM_STATE_ADD: c_long = 1;
const NET_ACTIVE_SOURCE_PAGER: c_long = 2;

unsafe extern "C" {
    fn dlopen(filename: *const c_char, flags: c_int) -> *mut c_void;
    fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
}

#[repr(C)]
union XClientMessageData {
    b: [u8; 20],
    l: [c_long; 5],
}

#[repr(C)]
struct XClientMessageEvent {
    type_: c_int,
    serial: c_ulong,
    send_event: c_int,
    display: *mut c_void,
    window: c_ulong,
    message_type: c_ulong,
    format: c_int,
    data: XClientMessageData,
}

#[repr(C)]
union XEvent {
    client: std::mem::ManuallyDrop<XClientMessageEvent>,
    pad: [c_long; 24],
}

struct GdkX11Symbols {
    display_get_type: unsafe extern "C" fn() -> glib::ffi::GType,
    display_get_xdisplay: unsafe extern "C" fn(*mut gdk::ffi::GdkDisplay) -> *mut c_void,
    surface_get_xid: unsafe extern "C" fn(*mut gdk::ffi::GdkSurface) -> c_ulong,
    get_server_time: Option<unsafe extern "C" fn(*mut gdk::ffi::GdkSurface) -> u32>,
    error_trap_push: Option<unsafe extern "C" fn(*mut gdk::ffi::GdkDisplay)>,
    error_trap_pop_ignored: Option<unsafe extern "C" fn(*mut gdk::ffi::GdkDisplay)>,
}

struct X11Symbols {
    _lib: *mut c_void,
    intern_atom: unsafe extern "C" fn(*mut c_void, *const c_char, c_int) -> c_ulong,
    default_screen: unsafe extern "C" fn(*mut c_void) -> c_int,
    default_root_window: unsafe extern "C" fn(*mut c_void) -> c_ulong,
    get_selection_owner: unsafe extern "C" fn(*mut c_void, c_ulong) -> c_ulong,
    set_selection_owner: unsafe extern "C" fn(*mut c_void, c_ulong, c_ulong, c_ulong) -> c_int,
    grab_server: unsafe extern "C" fn(*mut c_void) -> c_int,
    ungrab_server: unsafe extern "C" fn(*mut c_void) -> c_int,
    change_property: unsafe extern "C" fn(
        *mut c_void,
        c_ulong,
        c_ulong,
        c_ulong,
        c_int,
        c_int,
        *const c_uchar,
        c_int,
    ) -> c_int,
    send_event: unsafe extern "C" fn(*mut c_void, c_ulong, c_int, c_long, *mut XEvent) -> c_int,
    move_window: unsafe extern "C" fn(*mut c_void, c_ulong, c_int, c_int) -> c_int,
    raise_window: unsafe extern "C" fn(*mut c_void, c_ulong) -> c_int,
    map_raised: unsafe extern "C" fn(*mut c_void, c_ulong) -> c_int,
    translate_coordinates: unsafe extern "C" fn(
        *mut c_void,
        c_ulong,
        c_ulong,
        c_int,
        c_int,
        *mut c_int,
        *mut c_int,
        *mut c_ulong,
    ) -> c_int,
    query_pointer: unsafe extern "C" fn(
        *mut c_void,
        c_ulong,
        *mut c_ulong,
        *mut c_ulong,
        *mut c_int,
        *mut c_int,
        *mut c_int,
        *mut c_int,
        *mut c_uint,
    ) -> c_int,
    get_window_property: unsafe extern "C" fn(
        *mut c_void,
        c_ulong,
        c_ulong,
        c_long,
        c_long,
        c_int,
        c_ulong,
        *mut c_ulong,
        *mut c_int,
        *mut c_ulong,
        *mut c_ulong,
        *mut *mut c_uchar,
    ) -> c_int,
    query_tree: Option<
        unsafe extern "C" fn(
            *mut c_void,
            c_ulong,
            *mut c_ulong,
            *mut c_ulong,
            *mut *mut c_ulong,
            *mut c_uint,
        ) -> c_int,
    >,
    free: unsafe extern "C" fn(*mut c_void) -> c_int,
    flush: unsafe extern "C" fn(*mut c_void) -> c_int,
    sync: unsafe extern "C" fn(*mut c_void, c_int) -> c_int,
}

// SAFETY: loaded dynamic library symbols are immutable process-wide function pointers.
unsafe impl Send for GdkX11Symbols {}
unsafe impl Sync for GdkX11Symbols {}
unsafe impl Send for X11Symbols {}
unsafe impl Sync for X11Symbols {}

static GDK_X11: OnceLock<Option<GdkX11Symbols>> = OnceLock::new();
static X11: OnceLock<Option<X11Symbols>> = OnceLock::new();

unsafe fn load_sym<T>(handle: *mut c_void, name: &[u8]) -> Option<T> {
    let ptr = unsafe { dlsym(handle, name.as_ptr().cast()) };
    if ptr.is_null() {
        return None;
    }
    Some(unsafe { std::mem::transmute_copy(&ptr) })
}

fn gdk_x11() -> Option<&'static GdkX11Symbols> {
    GDK_X11
        .get_or_init(|| unsafe {
            Some(GdkX11Symbols {
                display_get_type: load_sym(RTLD_DEFAULT, b"gdk_x11_display_get_type\0")?,
                display_get_xdisplay: load_sym(RTLD_DEFAULT, b"gdk_x11_display_get_xdisplay\0")?,
                surface_get_xid: load_sym(RTLD_DEFAULT, b"gdk_x11_surface_get_xid\0")?,
                get_server_time: load_sym(RTLD_DEFAULT, b"gdk_x11_get_server_time\0"),
                error_trap_push: load_sym(RTLD_DEFAULT, b"gdk_x11_display_error_trap_push\0"),
                error_trap_pop_ignored: load_sym(
                    RTLD_DEFAULT,
                    b"gdk_x11_display_error_trap_pop_ignored\0",
                ),
            })
        })
        .as_ref()
}

fn x11() -> Option<&'static X11Symbols> {
    X11.get_or_init(|| unsafe {
        let lib = dlopen(c"libX11.so.6".as_ptr(), RTLD_LAZY | RTLD_LOCAL);
        let lib = if lib.is_null() {
            dlopen(c"libX11.so".as_ptr(), RTLD_LAZY | RTLD_LOCAL)
        } else {
            lib
        };
        if lib.is_null() {
            return None;
        }
        Some(X11Symbols {
            _lib: lib,
            intern_atom: load_sym(lib, b"XInternAtom\0")?,
            default_screen: load_sym(lib, b"XDefaultScreen\0")?,
            default_root_window: load_sym(lib, b"XDefaultRootWindow\0")?,
            get_selection_owner: load_sym(lib, b"XGetSelectionOwner\0")?,
            set_selection_owner: load_sym(lib, b"XSetSelectionOwner\0")?,
            grab_server: load_sym(lib, b"XGrabServer\0")?,
            ungrab_server: load_sym(lib, b"XUngrabServer\0")?,
            change_property: load_sym(lib, b"XChangeProperty\0")?,
            send_event: load_sym(lib, b"XSendEvent\0")?,
            move_window: load_sym(lib, b"XMoveWindow\0")?,
            raise_window: load_sym(lib, b"XRaiseWindow\0")?,
            map_raised: load_sym(lib, b"XMapRaised\0")?,
            translate_coordinates: load_sym(lib, b"XTranslateCoordinates\0")?,
            query_pointer: load_sym(lib, b"XQueryPointer\0")?,
            get_window_property: load_sym(lib, b"XGetWindowProperty\0")?,
            query_tree: load_sym(lib, b"XQueryTree\0"),
            free: load_sym(lib, b"XFree\0")?,
            flush: load_sym(lib, b"XFlush\0")?,
            sync: load_sym(lib, b"XSync\0")?,
        })
    })
    .as_ref()
}

pub fn is_x11_display(display: &gdk::Display) -> bool {
    let Some(syms) = gdk_x11() else {
        return false;
    };
    let x11_gtype = unsafe { (syms.display_get_type)() };
    display.type_().is_a(unsafe { glib::Type::from_glib(x11_gtype) })
}

pub fn open_x11_display(display_name: &str) -> Option<gdk::Display> {
    let _ = gdk_x11()?;
    let _ = x11()?;
    let display = gdk::Display::open(Some(display_name))?;
    if is_x11_display(&display) {
        Some(display)
    } else {
        None
    }
}

fn raw_xdisplay(display: &gdk::Display) -> Option<*mut c_void> {
    if display.is_closed() || !is_x11_display(display) {
        return None;
    }
    let syms = gdk_x11()?;
    let ptr = unsafe { (syms.display_get_xdisplay)(display.to_glib_none().0) };
    if ptr.is_null() { None } else { Some(ptr) }
}

fn intern_atom(xlib: &X11Symbols, xdisp: *mut c_void, name: &str) -> Option<c_ulong> {
    let cname = CString::new(name).ok()?;
    let atom = unsafe { (xlib.intern_atom)(xdisp, cname.as_ptr(), 0) };
    if atom == 0 { None } else { Some(atom) }
}

const PET_SINGLETON_SELECTION: &str = "_DEEPBOT_PET_SINGLETON";

pub(crate) fn is_foreign_singleton_owner(owner_xid: u64, own_xids: &[u64]) -> bool {
    owner_xid != 0 && !own_xids.contains(&owner_xid)
}

/// Checks whether another X11 window (not owned by this process) already holds the
/// `_DEEPBOT_PET_SINGLETON` selection on `display`.
pub fn has_foreign_pet_singleton(display: &gdk::Display, own_xids: &[u64]) -> bool {
    let (Some(xlib), Some(xdisp)) = (x11(), raw_xdisplay(display)) else {
        return false;
    };
    let Some(atom) = intern_atom(xlib, xdisp, PET_SINGLETON_SELECTION) else {
        return false;
    };
    let owner = unsafe { (xlib.get_selection_owner)(xdisp, atom) } as u64;
    is_foreign_singleton_owner(owner, own_xids)
}

/// Atomically claims `_DEEPBOT_PET_SINGLETON` selection ownership for `xid` without stealing it
/// from an existing foreign pet window. Returns `false` if another live pet already owns it.
pub fn try_claim_pet_singleton(display: &gdk::Display, xid: u64, own_xids: &[u64]) -> bool {
    xid != 0 && change_pet_owner(display, xid, own_xids)
}

pub fn release_pet_singleton(display: &gdk::Display, xid: u64) {
    if xid != 0 {
        change_pet_owner(display, 0, &[xid]);
    }
}

fn change_pet_owner(display: &gdk::Display, next: u64, own_xids: &[u64]) -> bool {
    let (Some(xlib), Some(xdisp)) = (x11(), raw_xdisplay(display)) else {
        return false;
    };
    let Some(atom) = intern_atom(xlib, xdisp, PET_SINGLETON_SELECTION) else {
        return false;
    };
    // XSetSelectionOwner unconditionally replaces the owner. Serialize only the read/compare/write
    // on this connection, and release the server before the verification round trip.
    unsafe {
        (xlib.grab_server)(xdisp);
        let current = (xlib.get_selection_owner)(xdisp, atom) as u64;
        let allowed = !is_foreign_singleton_owner(current, own_xids);
        if allowed && current != next {
            (xlib.set_selection_owner)(xdisp, atom, next as c_ulong, 0);
        }
        (xlib.ungrab_server)(xdisp);
        (xlib.flush)(xdisp);
        allowed && (current == next || (xlib.get_selection_owner)(xdisp, atom) as u64 == next)
    }
}

pub(crate) fn matches_pet_window_title(raw: &[u8]) -> bool {
    let trimmed = raw.split(|&b| b == 0).next().unwrap_or(raw);
    trimmed == PET_WINDOW_TITLE.as_bytes()
}

fn read_window_bytes_property(
    xlib: &X11Symbols,
    xdisp: *mut c_void,
    xid: c_ulong,
    prop_atom: c_ulong,
    req_type: c_ulong,
) -> Option<Vec<u8>> {
    let mut actual_type: c_ulong = 0;
    let mut actual_format: c_int = 0;
    let mut nitems: c_ulong = 0;
    let mut bytes_after: c_ulong = 0;
    let mut prop: *mut c_uchar = ptr::null_mut();
    let status = unsafe {
        (xlib.get_window_property)(
            xdisp,
            xid,
            prop_atom,
            0,
            32,
            0,
            req_type,
            &mut actual_type,
            &mut actual_format,
            &mut nitems,
            &mut bytes_after,
            &mut prop,
        )
    };
    if status != 0 || prop.is_null() {
        return None;
    }
    let bytes = if actual_format == 8 && nitems > 0 {
        unsafe { std::slice::from_raw_parts(prop, nitems as usize) }.to_vec()
    } else {
        Vec::new()
    };
    unsafe {
        (xlib.free)(prop.cast());
    }
    if bytes.is_empty() { None } else { Some(bytes) }
}

fn is_window_normal_state(
    xlib: &X11Symbols,
    xdisp: *mut c_void,
    xid: c_ulong,
    wm_state_atom: c_ulong,
) -> bool {
    let mut actual_type: c_ulong = 0;
    let mut actual_format: c_int = 0;
    let mut nitems: c_ulong = 0;
    let mut bytes_after: c_ulong = 0;
    let mut prop: *mut c_uchar = ptr::null_mut();
    let status = unsafe {
        (xlib.get_window_property)(
            xdisp,
            xid,
            wm_state_atom,
            0,
            2,
            0,
            0, // AnyPropertyType
            &mut actual_type,
            &mut actual_format,
            &mut nitems,
            &mut bytes_after,
            &mut prop,
        )
    };
    if status != 0 || prop.is_null() {
        return false;
    }
    let normal = actual_format == 32
        && nitems >= 1
        && unsafe { *prop.cast::<c_long>() == WM_NORMAL_STATE };
    unsafe {
        (xlib.free)(prop.cast());
    }
    normal
}

/// Checks whether another live DeepBot Pet window already exists on `display`, either via
/// `_DEEPBOT_PET_SINGLETON` selection ownership or as a mapped foreign `"DeepBot Pet"` window.
pub fn has_foreign_pet_window(display: &gdk::Display, own_xids: &[u64]) -> bool {
    if has_foreign_pet_singleton(display, own_xids) {
        return true;
    }
    let (Some(syms), Some(xlib), Some(xdisp)) = (gdk_x11(), x11(), raw_xdisplay(display)) else {
        return false;
    };
    let Some(query_tree) = xlib.query_tree else {
        return false;
    };
    let root = unsafe { (xlib.default_root_window)(xdisp) };
    let net_wm_name = intern_atom(xlib, xdisp, "_NET_WM_NAME");
    let utf8_string = intern_atom(xlib, xdisp, "UTF8_STRING").unwrap_or(0);
    let wm_name = intern_atom(xlib, xdisp, "WM_NAME");
    let wm_state = intern_atom(xlib, xdisp, "WM_STATE");

    let gdk_ptr = display.to_glib_none().0;
    if let Some(push) = syms.error_trap_push {
        unsafe { push(gdk_ptr) };
    }

    let mut root_ret: c_ulong = 0;
    let mut parent_ret: c_ulong = 0;
    let mut children: *mut c_ulong = ptr::null_mut();
    let mut nchildren: c_uint = 0;
    let ok = unsafe {
        query_tree(
            xdisp,
            root,
            &mut root_ret,
            &mut parent_ret,
            &mut children,
            &mut nchildren,
        )
    };

    let mut found_foreign = false;
    if ok != 0 && !children.is_null() {
        if nchildren > 0 {
            let slice = unsafe { std::slice::from_raw_parts(children, nchildren as usize) };
            for &child in slice {
                let child_u64 = child as u64;
                if child_u64 == 0 || own_xids.contains(&child_u64) {
                    continue;
                }
                let title_matches = net_wm_name
                    .and_then(|a| read_window_bytes_property(xlib, xdisp, child, a, utf8_string))
                    .is_some_and(|b| matches_pet_window_title(&b))
                    || wm_name
                        .and_then(|a| read_window_bytes_property(xlib, xdisp, child, a, XA_STRING))
                        .is_some_and(|b| matches_pet_window_title(&b));
                if !title_matches {
                    continue;
                }
                if wm_state.is_none_or(|a| is_window_normal_state(xlib, xdisp, child, a)) {
                    found_foreign = true;
                    break;
                }
            }
        }
        unsafe {
            (xlib.free)(children.cast());
        }
    }

    if let Some(pop) = syms.error_trap_pop_ignored {
        unsafe { pop(gdk_ptr) };
    }
    found_foreign
}

/// Checks `_NET_WM_CM_S<screen>` selection owner on pure X11 sessions to confirm an active
/// compositor for RGBA transparency.
pub fn has_x11_compositor(display: &gdk::Display) -> bool {
    let (Some(xlib), Some(xdisp)) = (x11(), raw_xdisplay(display)) else {
        return false;
    };
    let screen = unsafe { (xlib.default_screen)(xdisp) };
    let atom_name = format!("_NET_WM_CM_S{screen}");
    let Some(atom) = intern_atom(xlib, xdisp, &atom_name) else {
        return false;
    };
    unsafe { (xlib.get_selection_owner)(xdisp, atom) != 0 }
}

pub fn surface_xid(display: &gdk::Display, surface: &gdk::Surface) -> Option<u64> {
    if !is_x11_display(display) {
        return None;
    }
    let syms = gdk_x11()?;
    let xid = unsafe { (syms.surface_get_xid)(surface.to_glib_none().0) };
    if xid == 0 { None } else { Some(xid as u64) }
}

fn send_wm_state_add(xlib: &X11Symbols, xdisp: *mut c_void, root: c_ulong, xid: c_ulong, a1: c_ulong, a2: c_ulong) {
    let Some(wm_state) = intern_atom(xlib, xdisp, "_NET_WM_STATE") else {
        return;
    };
    let mut ev = XEvent {
        client: std::mem::ManuallyDrop::new(XClientMessageEvent {
            type_: CLIENT_MESSAGE,
            serial: 0,
            send_event: 1,
            display: xdisp,
            window: xid,
            message_type: wm_state,
            format: 32,
            data: XClientMessageData {
                l: [NET_WM_STATE_ADD, a1 as c_long, a2 as c_long, 1, 0],
            },
        }),
    };
    unsafe {
        (xlib.send_event)(
            xdisp,
            root,
            0,
            SUBSTRUCTURE_REDIRECT_MASK | SUBSTRUCTURE_NOTIFY_MASK,
            &mut ev,
        );
    }
}

/// Configures EWMH utility type, always-on-top, sticky across workspaces, and taskbar/pager skipping.
pub fn configure_pet_window(display: &gdk::Display, surface: &gdk::Surface) -> Result<u64, String> {
    let xlib = x11().ok_or_else(|| "libX11 unavailable".to_owned())?;
    let xdisp = raw_xdisplay(display).ok_or_else(|| "not an X11 display".to_owned())?;
    let xid = surface_xid(display, surface).ok_or_else(|| "pet surface has no XID".to_owned())?;
    let xid_ul = xid as c_ulong;
    let root = unsafe { (xlib.default_root_window)(xdisp) };

    if let (Some(wm_type), Some(utility)) = (
        intern_atom(xlib, xdisp, "_NET_WM_WINDOW_TYPE"),
        intern_atom(xlib, xdisp, "_NET_WM_WINDOW_TYPE_UTILITY"),
    ) {
        unsafe {
            (xlib.change_property)(
                xdisp,
                xid_ul,
                wm_type,
                XA_ATOM,
                32,
                PROP_MODE_REPLACE,
                (&utility as *const c_ulong).cast(),
                1,
            );
        }
    }

    let above = intern_atom(xlib, xdisp, "_NET_WM_STATE_ABOVE").unwrap_or(0);
    let sticky = intern_atom(xlib, xdisp, "_NET_WM_STATE_STICKY").unwrap_or(0);
    let skip_taskbar = intern_atom(xlib, xdisp, "_NET_WM_STATE_SKIP_TASKBAR").unwrap_or(0);
    let skip_pager = intern_atom(xlib, xdisp, "_NET_WM_STATE_SKIP_PAGER").unwrap_or(0);

    // Set initial property (before/at map) and also send ClientMessages (for already-mapped windows).
    if let Some(wm_state) = intern_atom(xlib, xdisp, "_NET_WM_STATE") {
        let states: Vec<c_ulong> = [above, sticky, skip_taskbar, skip_pager]
            .into_iter()
            .filter(|&a| a != 0)
            .collect();
        if !states.is_empty() {
            unsafe {
                (xlib.change_property)(
                    xdisp,
                    xid_ul,
                    wm_state,
                    XA_ATOM,
                    32,
                    PROP_MODE_REPLACE,
                    states.as_ptr().cast(),
                    states.len() as c_int,
                );
            }
        }
    }

    if above != 0 || sticky != 0 {
        send_wm_state_add(xlib, xdisp, root, xid_ul, above, sticky);
    }
    if skip_taskbar != 0 || skip_pager != 0 {
        send_wm_state_add(xlib, xdisp, root, xid_ul, skip_taskbar, skip_pager);
    }
    unsafe {
        (xlib.flush)(xdisp);
    }
    Ok(xid)
}

pub fn move_window(display: &gdk::Display, xid: u64, x_px: i32, y_px: i32) {
    let (Some(xlib), Some(xdisp)) = (x11(), raw_xdisplay(display)) else {
        return;
    };
    unsafe {
        (xlib.move_window)(xdisp, xid as c_ulong, x_px, y_px);
        (xlib.flush)(xdisp);
    }
}

/// Fetches the current X11 server timestamp from a realized X11 surface.
pub fn server_time(display: &gdk::Display, surface: &gdk::Surface) -> u32 {
    if !is_x11_display(display) {
        return 0;
    }
    let Some(syms) = gdk_x11() else {
        return 0;
    };
    let Some(get_time) = syms.get_server_time else {
        return 0;
    };
    unsafe { get_time(surface.to_glib_none().0) }
}

/// Formats a Freedesktop Startup Notification `new:` payload into 20-byte NUL-padded chunks
/// for `_NET_STARTUP_INFO_BEGIN` / `_NET_STARTUP_INFO` X11 client messages.
pub(crate) fn format_startup_notification_chunks(startup_id: &str, timestamp: u32) -> Vec<[u8; 20]> {
    let sanitized_id: String = startup_id
        .chars()
        .filter(|c| !matches!(c, '"' | '\\' | '\0' | '\r' | '\n'))
        .collect();
    let mut payload = format!(
        "new: ID=\"{sanitized_id}\" NAME=\"DeepBot\" SCREEN=0 TIMESTAMP={timestamp}"
    )
    .into_bytes();
    payload.push(0);

    let mut chunks = Vec::with_capacity(payload.len().div_ceil(20));
    for slice in payload.chunks(20) {
        let mut buf = [0u8; 20];
        buf[..slice.len()].copy_from_slice(slice);
        chunks.push(buf);
    }
    chunks
}

/// Broadcasts a Freedesktop `_NET_STARTUP_INFO_BEGIN` / `_NET_STARTUP_INFO` sequence on the
/// companion Xwayland display so a Wayland compositor (e.g. GNOME Mutter) honors the matching
/// `xdg_activation_v1` token passed via `gtk4::Window::set_startup_id`.
pub fn broadcast_startup_notification(
    display: &gdk::Display,
    sender_xid: u64,
    startup_id: &str,
    timestamp: u32,
) -> bool {
    let (Some(xlib), Some(xdisp)) = (x11(), raw_xdisplay(display)) else {
        return false;
    };
    let Some(begin_atom) = intern_atom(xlib, xdisp, "_NET_STARTUP_INFO_BEGIN") else {
        return false;
    };
    let Some(cont_atom) = intern_atom(xlib, xdisp, "_NET_STARTUP_INFO") else {
        return false;
    };
    let root = unsafe { (xlib.default_root_window)(xdisp) };
    let chunks = format_startup_notification_chunks(startup_id, timestamp);
    for (idx, chunk) in chunks.into_iter().enumerate() {
        let mut ev = XEvent {
            client: std::mem::ManuallyDrop::new(XClientMessageEvent {
                type_: CLIENT_MESSAGE,
                serial: 0,
                send_event: 1,
                display: xdisp,
                window: sender_xid as c_ulong,
                message_type: if idx == 0 { begin_atom } else { cont_atom },
                format: 8,
                data: XClientMessageData { b: chunk },
            }),
        };
        unsafe {
            (xlib.send_event)(xdisp, root, 0, PROPERTY_CHANGE_MASK, &mut ev);
        }
    }
    unsafe {
        (xlib.sync)(xdisp, 0);
    }
    true
}

/// Raises and activates an X11 toplevel window using EWMH `_NET_ACTIVE_WINDOW` with pager source
/// indication (`2`) plus `XMapRaised` / `XRaiseWindow` so window managers bring it above others.
pub fn activate_x11_window(display: &gdk::Display, xid: u64, timestamp: u32) {
    let (Some(xlib), Some(xdisp)) = (x11(), raw_xdisplay(display)) else {
        return;
    };
    let root = unsafe { (xlib.default_root_window)(xdisp) };
    let xid_ul = xid as c_ulong;
    unsafe {
        (xlib.map_raised)(xdisp, xid_ul);
        (xlib.raise_window)(xdisp, xid_ul);
    }
    if let Some(active_atom) = intern_atom(xlib, xdisp, "_NET_ACTIVE_WINDOW") {
        let mut ev = XEvent {
            client: std::mem::ManuallyDrop::new(XClientMessageEvent {
                type_: CLIENT_MESSAGE,
                serial: 0,
                send_event: 1,
                display: xdisp,
                window: xid_ul,
                message_type: active_atom,
                format: 32,
                data: XClientMessageData {
                    l: [NET_ACTIVE_SOURCE_PAGER, timestamp as c_long, 0, 0, 0],
                },
            }),
        };
        unsafe {
            (xlib.send_event)(
                xdisp,
                root,
                0,
                SUBSTRUCTURE_REDIRECT_MASK | SUBSTRUCTURE_NOTIFY_MASK,
                &mut ev,
            );
        }
    }
    unsafe {
        (xlib.flush)(xdisp);
    }
}

pub fn query_window_origin(display: &gdk::Display, xid: u64) -> Option<(i32, i32)> {
    let xlib = x11()?;
    let xdisp = raw_xdisplay(display)?;
    let root = unsafe { (xlib.default_root_window)(xdisp) };
    let mut rx: c_int = 0;
    let mut ry: c_int = 0;
    let mut child: c_ulong = 0;
    let ok = unsafe {
        (xlib.translate_coordinates)(xdisp, xid as c_ulong, root, 0, 0, &mut rx, &mut ry, &mut child)
    };
    if ok != 0 { Some((rx, ry)) } else { None }
}

pub fn query_pointer_root(display: &gdk::Display, xid: u64) -> Option<(i32, i32)> {
    let xlib = x11()?;
    let xdisp = raw_xdisplay(display)?;
    let mut root_ret: c_ulong = 0;
    let mut child_ret: c_ulong = 0;
    let mut root_x: c_int = 0;
    let mut root_y: c_int = 0;
    let mut win_x: c_int = 0;
    let mut win_y: c_int = 0;
    let mut mask: c_uint = 0;
    let ok = unsafe {
        (xlib.query_pointer)(
            xdisp,
            xid as c_ulong,
            &mut root_ret,
            &mut child_ret,
            &mut root_x,
            &mut root_y,
            &mut win_x,
            &mut win_y,
            &mut mask,
        )
    };
    if ok != 0 { Some((root_x, root_y)) } else { None }
}

pub fn query_net_workarea(display: &gdk::Display) -> Option<Rect> {
    let xlib = x11()?;
    let xdisp = raw_xdisplay(display)?;
    let root = unsafe { (xlib.default_root_window)(xdisp) };
    let atom = intern_atom(xlib, xdisp, "_NET_WORKAREA")?;

    let mut actual_type: c_ulong = 0;
    let mut actual_format: c_int = 0;
    let mut nitems: c_ulong = 0;
    let mut bytes_after: c_ulong = 0;
    let mut prop: *mut c_uchar = ptr::null_mut();

    let status = unsafe {
        (xlib.get_window_property)(
            xdisp,
            root,
            atom,
            0,
            4,
            0,
            XA_CARDINAL,
            &mut actual_type,
            &mut actual_format,
            &mut nitems,
            &mut bytes_after,
            &mut prop,
        )
    };
    if status != 0 || prop.is_null() {
        return None;
    }
    let result = if actual_format == 32 && nitems >= 4 {
        let vals = unsafe { std::slice::from_raw_parts(prop.cast::<c_long>(), 4) };
        let w = vals[2] as i32;
        let h = vals[3] as i32;
        if w > 0 && h > 0 {
            Some(Rect::new(vals[0] as i32, vals[1] as i32, w, h))
        } else {
            None
        }
    } else {
        None
    };
    unsafe {
        (xlib.free)(prop.cast());
    }
    result
}

pub(crate) fn should_ignore_active_xid(active_xid: u64, own_xids: &[u64]) -> bool {
    active_xid == 0 || own_xids.contains(&active_xid)
}

pub(crate) fn atoms_contain(atoms: &[c_ulong], target: c_ulong) -> bool {
    target != 0 && atoms.contains(&target)
}

/// Pure X11 check: reads `_NET_ACTIVE_WINDOW` on the root window and inspects whether its
/// `_NET_WM_STATE` contains `_NET_WM_STATE_FULLSCREEN`. Uses GDK's X11 error trap so racing
/// against a closing window never aborts the process.
pub fn is_active_window_fullscreen(display: &gdk::Display, own_xids: &[u64]) -> bool {
    let (Some(syms), Some(xlib), Some(xdisp)) = (gdk_x11(), x11(), raw_xdisplay(display)) else {
        return false;
    };
    let root = unsafe { (xlib.default_root_window)(xdisp) };
    let Some(active_atom) = intern_atom(xlib, xdisp, "_NET_ACTIVE_WINDOW") else {
        return false;
    };
    let Some(wm_state_atom) = intern_atom(xlib, xdisp, "_NET_WM_STATE") else {
        return false;
    };
    let Some(fullscreen_atom) = intern_atom(xlib, xdisp, "_NET_WM_STATE_FULLSCREEN") else {
        return false;
    };

    let mut actual_type: c_ulong = 0;
    let mut actual_format: c_int = 0;
    let mut nitems: c_ulong = 0;
    let mut bytes_after: c_ulong = 0;
    let mut prop: *mut c_uchar = ptr::null_mut();

    let active_xid = {
        let status = unsafe {
            (xlib.get_window_property)(
                xdisp,
                root,
                active_atom,
                0,
                1,
                0,
                XA_WINDOW,
                &mut actual_type,
                &mut actual_format,
                &mut nitems,
                &mut bytes_after,
                &mut prop,
            )
        };
        if status != 0 || prop.is_null() {
            return false;
        }
        let xid = if actual_format == 32 && nitems >= 1 {
            let vals = unsafe { std::slice::from_raw_parts(prop.cast::<c_ulong>(), 1) };
            vals[0] as u64
        } else {
            0
        };
        unsafe {
            (xlib.free)(prop.cast());
        }
        xid
    };

    if should_ignore_active_xid(active_xid, own_xids) {
        return false;
    }

    let gdk_ptr = display.to_glib_none().0;
    if let Some(push) = syms.error_trap_push {
        unsafe { push(gdk_ptr) };
    }

    actual_type = 0;
    actual_format = 0;
    nitems = 0;
    bytes_after = 0;
    prop = ptr::null_mut();

    let status = unsafe {
        (xlib.get_window_property)(
            xdisp,
            active_xid as c_ulong,
            wm_state_atom,
            0,
            64,
            0,
            XA_ATOM,
            &mut actual_type,
            &mut actual_format,
            &mut nitems,
            &mut bytes_after,
            &mut prop,
        )
    };

    let is_fullscreen = if status == 0 && !prop.is_null() && actual_format == 32 && nitems > 0 {
        let atoms = unsafe { std::slice::from_raw_parts(prop.cast::<c_ulong>(), nitems as usize) };
        atoms_contain(atoms, fullscreen_atom)
    } else {
        false
    };

    if !prop.is_null() {
        unsafe {
            (xlib.free)(prop.cast());
        }
    }
    if let Some(pop) = syms.error_trap_pop_ignored {
        unsafe { pop(gdk_ptr) };
    }
    is_fullscreen
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ignores_zero_and_own_pet_xids() {
        assert!(should_ignore_active_xid(0, &[101, 102]));
        assert!(should_ignore_active_xid(101, &[101, 102]));
        assert!(!should_ignore_active_xid(999, &[101, 102]));
    }

    #[test]
    fn identifies_foreign_pet_singleton_owner() {
        assert!(!is_foreign_singleton_owner(0, &[]));
        assert!(!is_foreign_singleton_owner(101, &[101, 102]));
        assert!(is_foreign_singleton_owner(999, &[101, 102]));
        assert!(is_foreign_singleton_owner(999, &[]));
    }

    #[test]
    fn matches_exact_pet_window_title_only() {
        assert!(matches_pet_window_title(b"DeepBot Pet"));
        assert!(matches_pet_window_title(b"DeepBot Pet\0"));
        assert!(!matches_pet_window_title(b"DeepBot Pet Bubble"));
        assert!(!matches_pet_window_title(b"DeepBot Pet Menu"));
        assert!(!matches_pet_window_title(b"DeepBot"));
    }

    #[test]
    fn detects_fullscreen_atom_in_wm_state_list() {
        assert!(atoms_contain(&[10, 42, 77], 42));
        assert!(!atoms_contain(&[10, 77], 42));
        assert!(!atoms_contain(&[0, 10], 0));
    }

    #[test]
    fn formats_startup_notification_into_nul_terminated_20_byte_chunks() {
        let chunks = format_startup_notification_chunks("deepbot/focus/1-2_TIME999", 999);
        assert!(chunks.len() >= 3);
        let joined: Vec<u8> = chunks.into_iter().flatten().collect();
        let end = joined.iter().position(|&b| b == 0).expect("NUL terminator");
        let text = std::str::from_utf8(&joined[..end]).expect("valid utf-8");
        assert_eq!(
            text,
            "new: ID=\"deepbot/focus/1-2_TIME999\" NAME=\"DeepBot\" SCREEN=0 TIMESTAMP=999"
        );
        assert!(joined[end..].iter().all(|&b| b == 0));
    }
}
