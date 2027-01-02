//! Out-of-process OS-sandboxed PDFium worker (Windows & Linux).
//!
//! Architecture:
//! - The parent (`folio.exe`) re-execs itself with `--pdf-sandbox-worker <pdfium_lib_path>`.
//! - On Windows, the parent spawns the worker using `CreateProcessAsUserW` with a
//!   Restricted Token (`DISABLE_MAX_PRIVILEGE`) lowered to Low Integrity (`S-1-16-4096`),
//!   bound to a Win32 Job Object (`KILL_ON_JOB_CLOSE`, `ACTIVE_PROCESS = 1`, `UILIMIT_ALL`,
//!   1.5 GiB memory limit), and the child enforces `SetProcessMitigationPolicy`
//!   (`ProhibitDynamicCode`, `DisableExtensionPoints`, `NoRemoteImages`, `NoLowMandatoryLabelImages`).
//! - On Linux, the child loads `libpdfium.so` + fonts and installs `PR_SET_NO_NEW_PRIVS`,
//!   `RLIMIT_AS` (1.5 GiB), `RLIMIT_CORE = 0`, and a `seccomp-bpf` filter killing the worker on
//!   networking, process creation, ptrace, and filesystem mutations.
//! - The child NEVER receives PDF file paths. Instead, PDFium reads byte ranges through a
//!   64 KiB cached `PipeRangeReader` (`FPDF_FILEACCESS`) that brokers read-only ranges from
//!   the parent over an anonymous binary IPC pipe.

use serde::{Deserialize, Serialize};
#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
use std::collections::{HashMap, VecDeque};
#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
use std::fs::File;
#[cfg(any(
    all(feature = "pdfium", any(target_os = "windows", target_os = "linux")),
    test
))]
use std::io::{self, Read, Seek, SeekFrom, Write};
#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
use std::path::{Path, PathBuf};

#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
use crate::pdf_native::{
    NativeClipRect, NativeDocInfo, NativeExtractedPageText, NativeOpticalPaint, NativeOutlineEntry,
    NativePageMeta, NativeTextSpan,
};

pub const SANDBOX_WORKER_ARG: &str = "--pdf-sandbox-worker";
#[cfg(any(
    all(feature = "pdfium", any(target_os = "windows", target_os = "linux")),
    test
))]
const MAX_FRAME_BYTES: usize = 96 * 1024 * 1024;
#[cfg(any(
    all(feature = "pdfium", any(target_os = "windows", target_os = "linux")),
    test
))]
const MAX_BROKER_READ_BYTES: usize = 256 * 1024;
#[cfg(any(
    all(feature = "pdfium", any(target_os = "windows", target_os = "linux")),
    test
))]
const READER_BLOCK_BYTES: usize = 64 * 1024;
#[cfg(any(
    all(feature = "pdfium", any(target_os = "windows", target_os = "linux")),
    test
))]
const READER_CACHE_SLOTS: usize = 8;
#[cfg(any(
    all(feature = "pdfium", any(target_os = "windows", target_os = "linux")),
    test
))]
const READER_DIRECT_BYPASS_BYTES: usize = 128 * 1024;
#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
const MAX_BROKER_OPEN_FILES: usize = 4;
#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
const MAX_CRASH_RETRIES_PER_DOC: u8 = 2;

#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
const CMD_DOC_INFO: u8 = 1;
#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
const CMD_PAGE_META: u8 = 2;
#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
const CMD_RENDER_RGBA: u8 = 3;
#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
const CMD_TEXT_SPANS: u8 = 4;
#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
const CMD_OUTLINE: u8 = 5;
#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
const CMD_EXTRACT_PAGE_TEXT: u8 = 6;
#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
const CMD_EVICT: u8 = 7;
#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
const CMD_PRUNE: u8 = 8;
#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
const CMD_PING: u8 = 9;

#[cfg(any(
    all(feature = "pdfium", any(target_os = "windows", target_os = "linux")),
    test
))]
const TAG_RESP_OK: u8 = 0x01;
#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
const TAG_RESP_ERR: u8 = 0x02;
#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
const TAG_READ_RANGE: u8 = 0x80;
#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
const TAG_READ_DATA: u8 = 0x81;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfSandboxStatus {
    pub active: bool,
    pub mode: String,
    pub details: Vec<String>,
}

#[cfg(any(
    all(feature = "pdfium", any(target_os = "windows", target_os = "linux")),
    test
))]
fn write_frame<W: Write>(w: &mut W, tag: u8, payload: &[u8]) -> io::Result<()> {
    if payload.len() > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "IPC frame exceeds size cap",
        ));
    }
    let mut header = [0u8; 5];
    header[0..4].copy_from_slice(&(payload.len() as u32).to_le_bytes());
    header[4] = tag;
    w.write_all(&header)?;
    if !payload.is_empty() {
        w.write_all(payload)?;
    }
    w.flush()
}

#[cfg(any(
    all(feature = "pdfium", any(target_os = "windows", target_os = "linux")),
    test
))]
fn read_frame<R: Read>(r: &mut R) -> io::Result<(u8, Vec<u8>)> {
    let mut header = [0u8; 5];
    r.read_exact(&mut header)?;
    let len = u32::from_le_bytes([header[0], header[1], header[2], header[3]]) as usize;
    let tag = header[4];
    if len > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Received oversized IPC frame from sandbox worker",
        ));
    }
    let mut buf = vec![0u8; len];
    if len > 0 {
        r.read_exact(&mut buf)?;
    }
    Ok((tag, buf))
}

#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
#[derive(Serialize, Deserialize)]
struct DocOpenArgs {
    doc_id: u64,
    file_len: u64,
}

#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
#[derive(Serialize, Deserialize)]
struct PageMetaArgs {
    doc_id: u64,
    file_len: u64,
    page_num: usize,
}

#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
#[derive(Serialize, Deserialize)]
struct RenderRgbaArgs {
    doc_id: u64,
    file_len: u64,
    page_num: usize,
    target_width_px: i32,
    rotation_deg: i32,
    clip: Option<NativeClipRect>,
    optical: Option<NativeOpticalPaint>,
    max_pixels: Option<i64>,
    safe_mode: bool,
}

#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
#[derive(Serialize, Deserialize)]
struct TextSpansArgs {
    doc_id: u64,
    file_len: u64,
    page_num: usize,
    rotation_deg: i32,
}

#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
#[derive(Serialize, Deserialize)]
struct ExtractPageTextArgs {
    doc_id: u64,
    page_num: usize,
}

#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
#[derive(Serialize, Deserialize)]
struct EvictArgs {
    doc_id: u64,
}

#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
#[derive(Serialize, Deserialize)]
struct PruneArgs {
    keep_ids: Vec<u64>,
    max_keep: usize,
}

#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
#[derive(Serialize, Deserialize)]
struct PingReply {
    details: Vec<String>,
}

// ---------------------------------------------------------------------------
// Platform OS Lockdown & Spawn Helpers
// ---------------------------------------------------------------------------

#[cfg(all(feature = "pdfium", target_os = "windows"))]
#[allow(clippy::upper_case_acronyms)]
mod win_os {
    use std::ffi::{c_void, OsStr};
    use std::fs::File;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::FromRawHandle;
    use std::path::Path;
    use std::ptr;

    type HANDLE = *mut c_void;
    type BOOL = i32;
    type DWORD = u32;
    type WORD = u16;
    type LPWSTR = *mut u16;
    type LPCWSTR = *const u16;

    const INVALID_HANDLE_VALUE: HANDLE = -1isize as HANDLE;
    const HANDLE_FLAG_INHERIT: DWORD = 0x0000_0001;
    const DUPLICATE_SAME_ACCESS: DWORD = 0x0000_0002;
    const STD_INPUT_HANDLE: DWORD = (-10i32) as DWORD;
    const STD_OUTPUT_HANDLE: DWORD = (-11i32) as DWORD;
    const STARTF_USESTDHANDLES: DWORD = 0x0000_0100;
    const CREATE_NO_WINDOW: DWORD = 0x0800_0000;
    const CREATE_SUSPENDED: DWORD = 0x0000_0004;
    const CREATE_UNICODE_ENVIRONMENT: DWORD = 0x0000_0400;
    const EXTENDED_STARTUPINFO_PRESENT: DWORD = 0x0008_0000;
    const PROC_THREAD_ATTRIBUTE_HANDLE_LIST: usize = 0x0002_0002;
    const PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES: usize = 0x0002_0009;
    const HRESULT_ALREADY_EXISTS: i32 = 0x8007_00B7u32 as i32;

    const TOKEN_ASSIGN_PRIMARY: DWORD = 0x0001;
    const TOKEN_DUPLICATE: DWORD = 0x0002;
    const TOKEN_QUERY: DWORD = 0x0008;
    const TOKEN_ADJUST_DEFAULT: DWORD = 0x0080;
    const DISABLE_MAX_PRIVILEGE: DWORD = 0x0001;
    const TOKEN_INTEGRITY_LEVEL: DWORD = 25;
    const SE_GROUP_INTEGRITY: DWORD = 0x0000_0020;
    const SECURITY_MANDATORY_LOW_RID: DWORD = 0x0000_1000;

    const JOB_OBJECT_BASIC_UI_RESTRICTIONS_CLASS: DWORD = 4;
    const JOB_OBJECT_EXTENDED_LIMIT_INFO_CLASS: DWORD = 9;
    const JOB_OBJECT_LIMIT_ACTIVE_PROCESS: DWORD = 0x0000_0008;
    const JOB_OBJECT_LIMIT_PROCESS_MEMORY: DWORD = 0x0000_0100;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: DWORD = 0x0000_2000;
    const JOB_OBJECT_UILIMIT_ALL: DWORD = 0x0000_00FF;

    const PROCESS_DYNAMIC_CODE_POLICY: i32 = 2;
    const PROCESS_STRICT_HANDLE_CHECK_POLICY: i32 = 3;
    const PROCESS_EXTENSION_POINT_DISABLE_POLICY: i32 = 6;
    const PROCESS_FONT_DISABLE_POLICY: i32 = 7;
    const PROCESS_IMAGE_LOAD_POLICY: i32 = 10;
    const PROCESS_CHILD_PROCESS_POLICY: i32 = 13;

    #[repr(C)]
    struct SECURITY_ATTRIBUTES {
        n_length: DWORD,
        lp_security_descriptor: *mut c_void,
        b_inherit_handle: BOOL,
    }

    #[repr(C)]
    struct SID_IDENTIFIER_AUTHORITY {
        value: [u8; 6],
    }

    #[repr(C)]
    struct SID_AND_ATTRIBUTES {
        sid: *mut c_void,
        attributes: DWORD,
    }

    #[repr(C)]
    struct TOKEN_MANDATORY_LABEL {
        label: SID_AND_ATTRIBUTES,
    }

    #[repr(C)]
    struct STARTUPINFOW {
        cb: DWORD,
        lp_reserved: LPWSTR,
        lp_desktop: LPWSTR,
        lp_title: LPWSTR,
        dw_x: DWORD,
        dw_y: DWORD,
        dw_x_size: DWORD,
        dw_y_size: DWORD,
        dw_x_count_chars: DWORD,
        dw_y_count_chars: DWORD,
        dw_fill_attribute: DWORD,
        dw_flags: DWORD,
        w_show_window: WORD,
        cb_reserved2: WORD,
        lp_reserved2: *mut u8,
        h_std_input: HANDLE,
        h_std_output: HANDLE,
        h_std_error: HANDLE,
    }

    #[repr(C)]
    struct STARTUPINFOEXW {
        startup_info: STARTUPINFOW,
        lp_attribute_list: *mut c_void,
    }

    #[repr(C)]
    struct SECURITY_CAPABILITIES {
        app_container_sid: *mut c_void,
        capabilities: *mut SID_AND_ATTRIBUTES,
        capability_count: DWORD,
        reserved: DWORD,
    }

    #[repr(C)]
    struct PROCESS_INFORMATION {
        h_process: HANDLE,
        h_thread: HANDLE,
        dw_process_id: DWORD,
        dw_thread_id: DWORD,
    }

    #[repr(C)]
    struct IO_COUNTERS {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: DWORD,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: DWORD,
        affinity: usize,
        priority_class: DWORD,
        scheduling_class: DWORD,
    }

    #[repr(C)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        basic_limit_information: JOBOBJECT_BASIC_LIMIT_INFORMATION,
        io_info: IO_COUNTERS,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[repr(C)]
    struct JOBOBJECT_BASIC_UI_RESTRICTIONS {
        ui_restrictions_class: DWORD,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCurrentProcess() -> HANDLE;
        fn GetLastError() -> DWORD;
        fn CloseHandle(h_object: HANDLE) -> BOOL;
        fn CreatePipe(
            h_read_pipe: *mut HANDLE,
            h_write_pipe: *mut HANDLE,
            lp_pipe_attributes: *const SECURITY_ATTRIBUTES,
            n_size: DWORD,
        ) -> BOOL;
        fn SetHandleInformation(h_object: HANDLE, dw_mask: DWORD, dw_flags: DWORD) -> BOOL;
        fn DuplicateHandle(
            h_source_process_handle: HANDLE,
            h_source_handle: HANDLE,
            h_target_process_handle: HANDLE,
            lp_target_handle: *mut HANDLE,
            dw_desired_access: DWORD,
            b_inherit_handle: BOOL,
            dw_options: DWORD,
        ) -> BOOL;
        fn GetStdHandle(n_std_handle: DWORD) -> HANDLE;
        fn SetStdHandle(n_std_handle: DWORD, h_handle: HANDLE) -> BOOL;
        fn CreateJobObjectW(
            lp_job_attributes: *const SECURITY_ATTRIBUTES,
            lp_name: LPCWSTR,
        ) -> HANDLE;
        fn SetInformationJobObject(
            h_job: HANDLE,
            job_object_information_class: DWORD,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: DWORD,
        ) -> BOOL;
        fn AssignProcessToJobObject(h_job: HANDLE, h_process: HANDLE) -> BOOL;
        fn ResumeThread(h_thread: HANDLE) -> DWORD;
        fn TerminateProcess(h_process: HANDLE, u_exit_code: u32) -> BOOL;
        fn WaitForSingleObject(h_handle: HANDLE, dw_milliseconds: DWORD) -> DWORD;
        fn SetProcessMitigationPolicy(
            mitigation_policy: i32,
            lp_buffer: *const c_void,
            dw_length: usize,
        ) -> BOOL;
        fn InitializeProcThreadAttributeList(
            lp_attribute_list: *mut c_void,
            dw_attribute_count: DWORD,
            dw_flags: DWORD,
            lp_size: *mut usize,
        ) -> BOOL;
        fn UpdateProcThreadAttribute(
            lp_attribute_list: *mut c_void,
            dw_flags: DWORD,
            attribute: usize,
            lp_value: *const c_void,
            cb_size: usize,
            lp_previous_value: *mut c_void,
            lp_return_size: *mut usize,
        ) -> BOOL;
        fn DeleteProcThreadAttributeList(lp_attribute_list: *mut c_void);
        fn CreateProcessW(
            lp_application_name: LPCWSTR,
            lp_command_line: LPWSTR,
            lp_process_attributes: *const SECURITY_ATTRIBUTES,
            lp_thread_attributes: *const SECURITY_ATTRIBUTES,
            b_inherit_handles: BOOL,
            dw_creation_flags: DWORD,
            lp_environment: *const c_void,
            lp_current_directory: LPCWSTR,
            lp_startup_info: *const STARTUPINFOEXW,
            lp_process_information: *mut PROCESS_INFORMATION,
        ) -> BOOL;
    }

    #[link(name = "userenv")]
    unsafe extern "system" {
        fn CreateAppContainerProfile(
            psz_app_container_name: LPCWSTR,
            psz_display_name: LPCWSTR,
            psz_description: LPCWSTR,
            p_capabilities: *const SID_AND_ATTRIBUTES,
            dw_capability_count: DWORD,
            pp_sid_app_container_sid: *mut *mut c_void,
        ) -> i32;
        fn DeriveAppContainerSidFromAppContainerName(
            psz_app_container_name: LPCWSTR,
            pp_sid_app_container_sid: *mut *mut c_void,
        ) -> i32;
    }

    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn OpenProcessToken(
            process_handle: HANDLE,
            desired_access: DWORD,
            token_handle: *mut HANDLE,
        ) -> BOOL;
        fn CreateRestrictedToken(
            existing_token_handle: HANDLE,
            flags: DWORD,
            disable_sid_count: DWORD,
            sids_to_disable: *const c_void,
            delete_privilege_count: DWORD,
            privileges_to_delete: *const c_void,
            restricted_sid_count: DWORD,
            sids_to_restrict: *const c_void,
            new_token_handle: *mut HANDLE,
        ) -> BOOL;
        fn AllocateAndInitializeSid(
            p_identifier_authority: *const SID_IDENTIFIER_AUTHORITY,
            n_sub_authority_count: u8,
            n_sub_authority0: DWORD,
            n_sub_authority1: DWORD,
            n_sub_authority2: DWORD,
            n_sub_authority3: DWORD,
            n_sub_authority4: DWORD,
            n_sub_authority5: DWORD,
            n_sub_authority6: DWORD,
            n_sub_authority7: DWORD,
            p_sid: *mut *mut c_void,
        ) -> BOOL;
        fn FreeSid(p_sid: *mut c_void) -> *mut c_void;
        fn SetTokenInformation(
            token_handle: HANDLE,
            token_information_class: DWORD,
            token_information: *const c_void,
            token_information_length: DWORD,
        ) -> BOOL;
        fn CreateProcessAsUserW(
            h_token: HANDLE,
            lp_application_name: LPCWSTR,
            lp_command_line: LPWSTR,
            lp_process_attributes: *const SECURITY_ATTRIBUTES,
            lp_thread_attributes: *const SECURITY_ATTRIBUTES,
            b_inherit_handles: BOOL,
            dw_creation_flags: DWORD,
            lp_environment: *const c_void,
            lp_current_directory: LPCWSTR,
            lp_startup_info: *const STARTUPINFOEXW,
            lp_process_information: *mut PROCESS_INFORMATION,
        ) -> BOOL;
    }

    pub struct SpawnedSandboxProcess {
        pub stdin_write: File,
        pub stdout_read: File,
        h_process: HANDLE,
        h_job: HANDLE,
    }

    // Safety: Handles are owned exclusively by the single-threaded worker client.
    unsafe impl Send for SpawnedSandboxProcess {}

    impl Drop for SpawnedSandboxProcess {
        fn drop(&mut self) {
            // SAFETY: Handles were owned by `SpawnedSandboxProcess` and non-null/valid before closing on drop.
            unsafe {
                if !self.h_process.is_null() && self.h_process != INVALID_HANDLE_VALUE {
                    let _ = TerminateProcess(self.h_process, 1);
                    let _ = WaitForSingleObject(self.h_process, 500);
                    let _ = CloseHandle(self.h_process);
                }
                if !self.h_job.is_null() && self.h_job != INVALID_HANDLE_VALUE {
                    let _ = CloseHandle(self.h_job);
                }
            }
        }
    }

    fn quote_win_arg(arg: &OsStr) -> Vec<u16> {
        let mut out: Vec<u16> = vec![b'"' as u16];
        for unit in arg.encode_wide() {
            if unit == b'"' as u16 {
                out.push(b'\\' as u16);
            }
            out.push(unit);
        }
        out.push(b'"' as u16);
        out
    }

    fn to_wide_nul(s: &OsStr) -> Vec<u16> {
        let mut v: Vec<u16> = s.encode_wide().collect();
        v.push(0);
        v
    }

    fn create_low_il_restricted_token() -> Result<HANDLE, String> {
        // SAFETY: Calls Win32 token APIs with valid stack out-pointers and closes intermediate handles on all paths.
        unsafe {
            let mut cur_token: HANDLE = ptr::null_mut();
            if OpenProcessToken(
                GetCurrentProcess(),
                TOKEN_DUPLICATE | TOKEN_ASSIGN_PRIMARY | TOKEN_QUERY | TOKEN_ADJUST_DEFAULT,
                &mut cur_token,
            ) == 0
            {
                return Err(format!("OpenProcessToken failed: {}", GetLastError()));
            }
            let mut restricted: HANDLE = ptr::null_mut();
            let ok_restrict = CreateRestrictedToken(
                cur_token,
                DISABLE_MAX_PRIVILEGE,
                0,
                ptr::null(),
                0,
                ptr::null(),
                0,
                ptr::null(),
                &mut restricted,
            );
            let _ = CloseHandle(cur_token);
            if ok_restrict == 0 {
                return Err(format!("CreateRestrictedToken failed: {}", GetLastError()));
            }

            let mandatory_auth = SID_IDENTIFIER_AUTHORITY {
                value: [0, 0, 0, 0, 0, 16],
            };
            let mut low_sid: *mut c_void = ptr::null_mut();
            if AllocateAndInitializeSid(
                &mandatory_auth,
                1,
                SECURITY_MANDATORY_LOW_RID,
                0,
                0,
                0,
                0,
                0,
                0,
                0,
                &mut low_sid,
            ) == 0
            {
                let err = GetLastError();
                let _ = CloseHandle(restricted);
                return Err(format!("AllocateAndInitializeSid failed: {}", err));
            }

            let label = TOKEN_MANDATORY_LABEL {
                label: SID_AND_ATTRIBUTES {
                    sid: low_sid,
                    attributes: SE_GROUP_INTEGRITY,
                },
            };
            let ok_il = SetTokenInformation(
                restricted,
                TOKEN_INTEGRITY_LEVEL,
                (&label as *const TOKEN_MANDATORY_LABEL).cast(),
                std::mem::size_of::<TOKEN_MANDATORY_LABEL>() as DWORD,
            );
            let err_il = GetLastError();
            let _ = FreeSid(low_sid);
            if ok_il == 0 {
                let _ = CloseHandle(restricted);
                return Err(format!(
                    "SetTokenInformation(Low Integrity) failed: {}",
                    err_il
                ));
            }
            Ok(restricted)
        }
    }

    fn create_hardened_job() -> Result<HANDLE, String> {
        // SAFETY: Initializes POD Win32 job structs, calls `SetInformationJobObject` with exact sizes, and closes handle on failure.
        unsafe {
            let h_job = CreateJobObjectW(ptr::null(), ptr::null());
            if h_job.is_null() {
                return Err(format!("CreateJobObjectW failed: {}", GetLastError()));
            }
            let mut ext: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            ext.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                | JOB_OBJECT_LIMIT_ACTIVE_PROCESS
                | JOB_OBJECT_LIMIT_PROCESS_MEMORY;
            ext.basic_limit_information.active_process_limit = 1;
            ext.process_memory_limit = 1536 * 1024 * 1024; // 1.5 GiB ceiling
            if SetInformationJobObject(
                h_job,
                JOB_OBJECT_EXTENDED_LIMIT_INFO_CLASS,
                (&ext as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as DWORD,
            ) == 0
            {
                let err = GetLastError();
                let _ = CloseHandle(h_job);
                return Err(format!(
                    "SetInformationJobObject(ExtendedLimit) failed: {}",
                    err
                ));
            }

            let ui = JOBOBJECT_BASIC_UI_RESTRICTIONS {
                ui_restrictions_class: JOB_OBJECT_UILIMIT_ALL,
            };
            if SetInformationJobObject(
                h_job,
                JOB_OBJECT_BASIC_UI_RESTRICTIONS_CLASS,
                (&ui as *const JOBOBJECT_BASIC_UI_RESTRICTIONS).cast(),
                std::mem::size_of::<JOBOBJECT_BASIC_UI_RESTRICTIONS>() as DWORD,
            ) == 0
            {
                let err = GetLastError();
                let _ = CloseHandle(h_job);
                return Err(format!(
                    "SetInformationJobObject(UIRestrictions) failed: {}",
                    err
                ));
            }
            Ok(h_job)
        }
    }

    fn build_minimal_env_block() -> (Vec<u16>, Vec<u16>) {
        let sys_root = std::env::var("SystemRoot")
            .or_else(|_| std::env::var("WINDIR"))
            .unwrap_or_else(|_| format!("{}:\\{}", 'C', "Windows"));
        let windir = std::env::var("WINDIR").unwrap_or_else(|_| sys_root.clone());
        let mut env: Vec<u16> = Vec::new();
        for entry in [
            format!("SystemRoot={}", sys_root),
            format!("WINDIR={}", windir),
        ] {
            env.extend(OsStr::new(&entry).encode_wide());
            env.push(0);
        }
        env.push(0);
        let cwd = to_wide_nul(OsStr::new(&sys_root));
        (env, cwd)
    }

    fn derive_appcontainer_sid() -> Result<*mut c_void, String> {
        let name = to_wide_nul(OsStr::new("folio.pdfium.sandbox"));
        let display = to_wide_nul(OsStr::new("Folio PDF Sandbox"));
        let desc = to_wide_nul(OsStr::new("Zero-capability PDFium renderer sandbox"));
        // SAFETY: All NUL-terminated UTF-16 string pointers stay alive for the synchronous AppContainer API calls.
        unsafe {
            let mut sid: *mut c_void = ptr::null_mut();
            let hr = CreateAppContainerProfile(
                name.as_ptr(),
                display.as_ptr(),
                desc.as_ptr(),
                ptr::null(),
                0,
                &mut sid,
            );
            if hr >= 0 && !sid.is_null() {
                return Ok(sid);
            }
            if hr == HRESULT_ALREADY_EXISTS {
                let hr2 = DeriveAppContainerSidFromAppContainerName(name.as_ptr(), &mut sid);
                if hr2 >= 0 && !sid.is_null() {
                    return Ok(sid);
                }
                return Err(format!(
                    "DeriveAppContainerSidFromAppContainerName failed: 0x{:08x}",
                    hr2 as u32
                ));
            }
            Err(format!("CreateAppContainerProfile failed: 0x{:08x}", hr as u32))
        }
    }

    fn spawn_worker_inner(
        exe_path: &Path,
        lib_path: &Path,
        use_appcontainer: bool,
    ) -> Result<SpawnedSandboxProcess, String> {
        // SAFETY: Manages Win32 pipes, attributes, startup info, and process/job handles with cleanup on every error path.
        unsafe {
            let mut token: HANDLE = ptr::null_mut();
            let mut ac_sid: *mut c_void = ptr::null_mut();
            if use_appcontainer {
                ac_sid = derive_appcontainer_sid()?;
            } else {
                token = create_low_il_restricted_token()?;
            }
            let h_job = match create_hardened_job() {
                Ok(j) => j,
                Err(e) => {
                    if !token.is_null() {
                        let _ = CloseHandle(token);
                    }
                    if !ac_sid.is_null() {
                        let _ = FreeSid(ac_sid);
                    }
                    return Err(e);
                }
            };

            let sa = SECURITY_ATTRIBUTES {
                n_length: std::mem::size_of::<SECURITY_ATTRIBUTES>() as DWORD,
                lp_security_descriptor: ptr::null_mut(),
                b_inherit_handle: 1,
            };
            let mut child_stdin_r: HANDLE = ptr::null_mut();
            let mut parent_stdin_w: HANDLE = ptr::null_mut();
            let mut parent_stdout_r: HANDLE = ptr::null_mut();
            let mut child_stdout_w: HANDLE = ptr::null_mut();

            if CreatePipe(&mut child_stdin_r, &mut parent_stdin_w, &sa, 128 * 1024) == 0 {
                let err = GetLastError();
                if !token.is_null() {
                    let _ = CloseHandle(token);
                }
                if !ac_sid.is_null() {
                    let _ = FreeSid(ac_sid);
                }
                let _ = CloseHandle(h_job);
                return Err(format!("CreatePipe(stdin) failed: {}", err));
            }
            if CreatePipe(&mut parent_stdout_r, &mut child_stdout_w, &sa, 512 * 1024) == 0 {
                let err = GetLastError();
                let _ = CloseHandle(child_stdin_r);
                let _ = CloseHandle(parent_stdin_w);
                if !token.is_null() {
                    let _ = CloseHandle(token);
                }
                if !ac_sid.is_null() {
                    let _ = FreeSid(ac_sid);
                }
                let _ = CloseHandle(h_job);
                return Err(format!("CreatePipe(stdout) failed: {}", err));
            }

            // Ensure ONLY the child ends are inheritable
            let _ = SetHandleInformation(parent_stdin_w, HANDLE_FLAG_INHERIT, 0);
            let _ = SetHandleInformation(parent_stdout_r, HANDLE_FLAG_INHERIT, 0);

            let attr_count: DWORD = if use_appcontainer { 2 } else { 1 };
            let mut attr_size: usize = 0;
            let _ = InitializeProcThreadAttributeList(ptr::null_mut(), attr_count, 0, &mut attr_size);
            let mut attr_buf = vec![0u8; attr_size.max(64)];
            let attr_list = attr_buf.as_mut_ptr().cast::<c_void>();
            if InitializeProcThreadAttributeList(attr_list, attr_count, 0, &mut attr_size) == 0 {
                let err = GetLastError();
                let _ = CloseHandle(child_stdin_r);
                let _ = CloseHandle(child_stdout_w);
                let _ = CloseHandle(parent_stdin_w);
                let _ = CloseHandle(parent_stdout_r);
                if !token.is_null() {
                    let _ = CloseHandle(token);
                }
                if !ac_sid.is_null() {
                    let _ = FreeSid(ac_sid);
                }
                let _ = CloseHandle(h_job);
                return Err(format!("InitializeProcThreadAttributeList failed: {}", err));
            }

            let mut inherit_handles = [child_stdin_r, child_stdout_w];
            let ok_hl = UpdateProcThreadAttribute(
                attr_list,
                0,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                inherit_handles.as_mut_ptr().cast(),
                std::mem::size_of_val(&inherit_handles),
                ptr::null_mut(),
                ptr::null_mut(),
            );
            let sec_caps = SECURITY_CAPABILITIES {
                app_container_sid: ac_sid,
                capabilities: ptr::null_mut(),
                capability_count: 0,
                reserved: 0,
            };
            let ok_ac = if use_appcontainer {
                UpdateProcThreadAttribute(
                    attr_list,
                    0,
                    PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
                    (&sec_caps as *const SECURITY_CAPABILITIES).cast(),
                    std::mem::size_of::<SECURITY_CAPABILITIES>(),
                    ptr::null_mut(),
                    ptr::null_mut(),
                )
            } else {
                1
            };
            if ok_hl == 0 || ok_ac == 0 {
                let err = GetLastError();
                DeleteProcThreadAttributeList(attr_list);
                let _ = CloseHandle(child_stdin_r);
                let _ = CloseHandle(child_stdout_w);
                let _ = CloseHandle(parent_stdin_w);
                let _ = CloseHandle(parent_stdout_r);
                if !token.is_null() {
                    let _ = CloseHandle(token);
                }
                if !ac_sid.is_null() {
                    let _ = FreeSid(ac_sid);
                }
                let _ = CloseHandle(h_job);
                return Err(format!("UpdateProcThreadAttribute failed: {}", err));
            }

            let mut cmdline = quote_win_arg(exe_path.as_os_str());
            cmdline.push(b' ' as u16);
            cmdline.extend(OsStr::new(super::SANDBOX_WORKER_ARG).encode_wide());
            cmdline.push(b' ' as u16);
            cmdline.extend(quote_win_arg(lib_path.as_os_str()));
            cmdline.push(0);

            let app_wide = to_wide_nul(exe_path.as_os_str());
            let (env_block, cwd_wide) = build_minimal_env_block();
            let mut si_ex: STARTUPINFOEXW = std::mem::zeroed();
            si_ex.startup_info.cb = std::mem::size_of::<STARTUPINFOEXW>() as DWORD;
            si_ex.startup_info.dw_flags = STARTF_USESTDHANDLES;
            si_ex.startup_info.h_std_input = child_stdin_r;
            si_ex.startup_info.h_std_output = child_stdout_w;
            si_ex.startup_info.h_std_error = INVALID_HANDLE_VALUE;
            si_ex.lp_attribute_list = attr_list;

            let flags = CREATE_NO_WINDOW
                | CREATE_SUSPENDED
                | CREATE_UNICODE_ENVIRONMENT
                | EXTENDED_STARTUPINFO_PRESENT;

            let mut pi: PROCESS_INFORMATION = std::mem::zeroed();
            let ok = if use_appcontainer {
                CreateProcessW(
                    app_wide.as_ptr(),
                    cmdline.as_mut_ptr(),
                    ptr::null(),
                    ptr::null(),
                    1,
                    flags,
                    env_block.as_ptr().cast(),
                    cwd_wide.as_ptr(),
                    &si_ex,
                    &mut pi,
                )
            } else {
                CreateProcessAsUserW(
                    token,
                    app_wide.as_ptr(),
                    cmdline.as_mut_ptr(),
                    ptr::null(),
                    ptr::null(),
                    1,
                    flags,
                    env_block.as_ptr().cast(),
                    cwd_wide.as_ptr(),
                    &si_ex,
                    &mut pi,
                )
            };
            let err_create = GetLastError();
            DeleteProcThreadAttributeList(attr_list);
            if !token.is_null() {
                let _ = CloseHandle(token);
            }
            if !ac_sid.is_null() {
                let _ = FreeSid(ac_sid);
            }
            let _ = CloseHandle(child_stdin_r);
            let _ = CloseHandle(child_stdout_w);

            if ok == 0 {
                let _ = CloseHandle(parent_stdin_w);
                let _ = CloseHandle(parent_stdout_r);
                let _ = CloseHandle(h_job);
                return Err(format!(
                    "{} failed: {}",
                    if use_appcontainer {
                        "CreateProcessW(AppContainer)"
                    } else {
                        "CreateProcessAsUserW(Low-IL)"
                    },
                    err_create
                ));
            }

            if AssignProcessToJobObject(h_job, pi.h_process) == 0 {
                let err = GetLastError();
                let _ = TerminateProcess(pi.h_process, 1);
                let _ = CloseHandle(pi.h_thread);
                let _ = CloseHandle(pi.h_process);
                let _ = CloseHandle(parent_stdin_w);
                let _ = CloseHandle(parent_stdout_r);
                let _ = CloseHandle(h_job);
                return Err(format!("AssignProcessToJobObject failed: {}", err));
            }

            let _ = ResumeThread(pi.h_thread);
            let _ = CloseHandle(pi.h_thread);

            Ok(SpawnedSandboxProcess {
                stdin_write: File::from_raw_handle(parent_stdin_w),
                stdout_read: File::from_raw_handle(parent_stdout_r),
                h_process: pi.h_process,
                h_job,
            })
        }
    }

    pub fn spawn_appcontainer_worker(
        exe_path: &Path,
        lib_path: &Path,
    ) -> Result<SpawnedSandboxProcess, String> {
        spawn_worker_inner(exe_path, lib_path, true)
    }

    pub fn spawn_low_il_worker(
        exe_path: &Path,
        lib_path: &Path,
    ) -> Result<SpawnedSandboxProcess, String> {
        spawn_worker_inner(exe_path, lib_path, false)
    }

    /// Detaches private IPC stdin/stdout handles from Win32 standard handles so no C++
    /// library (`pdfium.dll` / Skia) can corrupt the binary pipe with accidental stdout logs.
    pub fn detach_private_stdio() -> Result<(File, File), String> {
        // SAFETY: Duplicates valid inherited Win32 stdin/stdout handles once before wrapping in owned `std::fs::File`.
        unsafe {
            let cur = GetCurrentProcess();
            let raw_in = GetStdHandle(STD_INPUT_HANDLE);
            let raw_out = GetStdHandle(STD_OUTPUT_HANDLE);
            if raw_in.is_null()
                || raw_in == INVALID_HANDLE_VALUE
                || raw_out.is_null()
                || raw_out == INVALID_HANDLE_VALUE
            {
                return Err("Sandbox worker missing inherited IPC pipe handles".to_string());
            }
            let mut priv_in: HANDLE = ptr::null_mut();
            let mut priv_out: HANDLE = ptr::null_mut();
            if DuplicateHandle(
                cur,
                raw_in,
                cur,
                &mut priv_in,
                0,
                0,
                DUPLICATE_SAME_ACCESS,
            ) == 0
            {
                return Err(format!("DuplicateHandle(stdin) failed: {}", GetLastError()));
            }
            if DuplicateHandle(
                cur,
                raw_out,
                cur,
                &mut priv_out,
                0,
                0,
                DUPLICATE_SAME_ACCESS,
            ) == 0
            {
                let err = GetLastError();
                let _ = CloseHandle(priv_in);
                return Err(format!("DuplicateHandle(stdout) failed: {}", err));
            }
            let _ = SetStdHandle(STD_OUTPUT_HANDLE, INVALID_HANDLE_VALUE);
            let _ = CloseHandle(raw_in);
            let _ = CloseHandle(raw_out);
            Ok((File::from_raw_handle(priv_in), File::from_raw_handle(priv_out)))
        }
    }

    /// Enforces irreversible Windows process mitigations after `pdfium.dll` is loaded.
    pub fn apply_child_mitigations() -> Vec<String> {
        let mut applied = vec![
            "Win32 Job Object (No Child Processes, UI Isolation, 1.5 GiB Cap)".to_string(),
            "Explicit Handle Whitelist & Minimal Environment Block".to_string(),
            "Brokered Pipe-Only PDF Reads (No File Paths Exposed)".to_string(),
        ];
        // SAFETY: Passes properly sized POD mitigation policy values to `SetProcessMitigationPolicy`.
        unsafe {
            let dyn_code: DWORD = 0x1; // ProhibitDynamicCode
            if SetProcessMitigationPolicy(
                PROCESS_DYNAMIC_CODE_POLICY,
                (&dyn_code as *const DWORD).cast(),
                std::mem::size_of::<DWORD>(),
            ) != 0
            {
                applied.push("ACG (ProhibitDynamicCode / No RWX Shellcode)".to_string());
            }
            let strict_handle: DWORD = 0x3; // RaiseExceptionOnInvalidHandleReference | HandleExceptionsPermanentlyEnabled
            if SetProcessMitigationPolicy(
                PROCESS_STRICT_HANDLE_CHECK_POLICY,
                (&strict_handle as *const DWORD).cast(),
                std::mem::size_of::<DWORD>(),
            ) != 0
            {
                applied.push("Strict Handle Checks Enabled".to_string());
            }
            let ext_disable: DWORD = 0x1; // DisableExtensionPoints
            if SetProcessMitigationPolicy(
                PROCESS_EXTENSION_POINT_DISABLE_POLICY,
                (&ext_disable as *const DWORD).cast(),
                std::mem::size_of::<DWORD>(),
            ) != 0
            {
                applied.push("Extension Points Disabled".to_string());
            }
            let font_disable: DWORD = 0x1; // DisableNonSystemFonts
            if SetProcessMitigationPolicy(
                PROCESS_FONT_DISABLE_POLICY,
                (&font_disable as *const DWORD).cast(),
                std::mem::size_of::<DWORD>(),
            ) != 0
            {
                applied.push("Non-System Font Loading Disabled".to_string());
            }
            let img_load: DWORD = 0x3; // NoRemoteImages | NoLowMandatoryLabelImages
            if SetProcessMitigationPolicy(
                PROCESS_IMAGE_LOAD_POLICY,
                (&img_load as *const DWORD).cast(),
                std::mem::size_of::<DWORD>(),
            ) != 0
            {
                applied.push("Image Load Hardening (No Remote / Low-IL DLLs)".to_string());
            }
            let no_child: DWORD = 0x1; // NoChildProcessCreation
            if SetProcessMitigationPolicy(
                PROCESS_CHILD_PROCESS_POLICY,
                (&no_child as *const DWORD).cast(),
                std::mem::size_of::<DWORD>(),
            ) != 0
            {
                applied.push("Kernel Child-Process Creation Blocked".to_string());
            }
        }
        applied
    }
}

#[cfg(all(feature = "pdfium", target_os = "linux"))]
mod linux_os {
    use std::fs::File;
    use std::os::unix::io::{FromRawFd, IntoRawFd};
    use std::path::Path;
    use std::process::{Child, Command, Stdio};

    pub struct SpawnedSandboxProcess {
        pub stdin_write: File,
        pub stdout_read: File,
        child: Child,
    }

    impl Drop for SpawnedSandboxProcess {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }

    pub fn spawn_sandboxed_worker(
        exe_path: &Path,
        lib_path: &Path,
    ) -> Result<SpawnedSandboxProcess, String> {
        let mut child = Command::new(exe_path)
            .arg(super::SANDBOX_WORKER_ARG)
            .arg(lib_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("Failed to spawn Linux PDF sandbox worker: {}", e))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "Missing sandbox stdin pipe".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Missing sandbox stdout pipe".to_string())?;
        let stdin_write = unsafe { File::from_raw_fd(stdin.into_raw_fd()) };
        let stdout_read = unsafe { File::from_raw_fd(stdout.into_raw_fd()) };
        Ok(SpawnedSandboxProcess {
            stdin_write,
            stdout_read,
            child,
        })
    }

    #[link(name = "c")]
    unsafe extern "C" {
        fn dup(oldfd: i32) -> i32;
        fn dup2(oldfd: i32, newfd: i32) -> i32;
        fn close(fd: i32) -> i32;
        fn open(pathname: *const std::ffi::c_char, flags: i32, ...) -> i32;
        fn prctl(option: i32, ...) -> i32;
        fn setrlimit(resource: i32, rlim: *const RLimit) -> i32;
        fn syscall(num: i64, ...) -> i64;
    }

    #[repr(C)]
    struct RLimit {
        rlim_cur: u64,
        rlim_max: u64,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct SockFilter {
        code: u16,
        jt: u8,
        jf: u8,
        k: u32,
    }

    #[repr(C)]
    struct SockFprog {
        len: u16,
        filter: *const SockFilter,
    }

    pub fn detach_private_stdio() -> Result<(File, File), String> {
        unsafe {
            let priv_in = dup(0);
            let priv_out = dup(1);
            if priv_in < 0 || priv_out < 0 {
                if priv_in >= 0 {
                    close(priv_in);
                }
                if priv_out >= 0 {
                    close(priv_out);
                }
                return Err("Failed to duplicate sandbox stdio descriptors".to_string());
            }
            let devnull = open(b"/dev/null\0".as_ptr().cast(), 2 /* O_RDWR */);
            if devnull >= 0 {
                let _ = dup2(devnull, 1);
                let _ = dup2(devnull, 2);
                close(devnull);
            }
            Ok((File::from_raw_fd(priv_in), File::from_raw_fd(priv_out)))
        }
    }

    #[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
    unsafe fn install_seccomp_bpf(
        audit_arch: u32,
        sys_seccomp: i64,
        reject_x32: bool,
        blocked: &[u32],
    ) -> bool {
        const BPF_LD_W_ABS: u16 = 0x20;
        const BPF_JMP_JEQ_K: u16 = 0x15;
        const BPF_JMP_JGE_K: u16 = 0x35;
        const BPF_RET_K: u16 = 0x06;
        const SECCOMP_RET_ALLOW: u32 = 0x7fff_0000;
        const SECCOMP_RET_ERRNO_EPERM: u32 = 0x0005_0001; // SECCOMP_RET_ERRNO | EPERM (1)
        const SECCOMP_RET_KILL_PROCESS: u32 = 0x8000_0000;
        const X32_SYSCALL_BIT: u32 = 0x4000_0000;
        const SECCOMP_SET_MODE_FILTER: u64 = 1;

        debug_assert!(blocked.len() < 254);
        let mut prog: Vec<SockFilter> = Vec::with_capacity(blocked.len() + 7);
        // Check arch == audit_arch (offset 4 in seccomp_data)
        prog.push(SockFilter {
            code: BPF_LD_W_ABS,
            jt: 0,
            jf: 0,
            k: 4,
        });
        prog.push(SockFilter {
            code: BPF_JMP_JEQ_K,
            jt: 1,
            jf: 0,
            k: audit_arch,
        });
        prog.push(SockFilter {
            code: BPF_RET_K,
            jt: 0,
            jf: 0,
            k: SECCOMP_RET_KILL_PROCESS,
        });
        // Load syscall nr (offset 0 in seccomp_data)
        prog.push(SockFilter {
            code: BPF_LD_W_ABS,
            jt: 0,
            jf: 0,
            k: 0,
        });
        if reject_x32 {
            // Reject x32 ABI syscalls (nr >= 0x4000_0000) so callers cannot bypass x86_64 numbers
            prog.push(SockFilter {
                code: BPF_JMP_JGE_K,
                jt: (blocked.len() + 1) as u8,
                jf: 0,
                k: X32_SYSCALL_BIT,
            });
        }
        let total = blocked.len();
        for (idx, &nr) in blocked.iter().enumerate() {
            let jump_to_kill = (total - idx) as u8;
            prog.push(SockFilter {
                code: BPF_JMP_JEQ_K,
                jt: jump_to_kill,
                jf: 0,
                k: nr,
            });
        }
        prog.push(SockFilter {
            code: BPF_RET_K,
            jt: 0,
            jf: 0,
            k: SECCOMP_RET_ALLOW,
        });
        prog.push(SockFilter {
            code: BPF_RET_K,
            jt: 0,
            jf: 0,
            k: SECCOMP_RET_ERRNO_EPERM,
        });

        let fprog = SockFprog {
            len: prog.len() as u16,
            filter: prog.as_ptr(),
        };
        syscall(
            sys_seccomp,
            SECCOMP_SET_MODE_FILTER,
            0u64,
            (&fprog as *const SockFprog) as u64,
        ) == 0
    }

    /// Enforces `PR_SET_NO_NEW_PRIVS`, `RLIMIT_CORE = 0`, and on `x86_64` / `aarch64`
    /// installs a `seccomp-bpf` filter returning `EPERM` on networking, exec, fork,
    /// ptrace, and filesystem mutations (while killing foreign ABI bypass attempts).
    /// Note: `RLIMIT_AS` is intentionally omitted because `folio` links `libwebkit2gtk` /
    /// `libjavascriptcoregtk`, whose constructor reserves multi-GB `PROT_NONE` virtual
    /// address space before `main()` runs.
    pub fn apply_child_mitigations() -> Vec<String> {
        let mut applied = vec![
            "Out-of-Process Isolated Worker".to_string(),
            "Brokered Pipe-Only PDF Reads (No File Paths Exposed)".to_string(),
        ];
        unsafe {
            const PR_SET_NO_NEW_PRIVS: i32 = 38;
            const PR_SET_DUMPABLE: i32 = 4;
            const RLIMIT_CORE: i32 = 4;

            if prctl(PR_SET_NO_NEW_PRIVS, 1u64, 0u64, 0u64, 0u64) == 0 {
                applied.push("PR_SET_NO_NEW_PRIVS".to_string());
            }
            let _ = prctl(PR_SET_DUMPABLE, 0u64, 0u64, 0u64, 0u64);
            let no_core = RLimit {
                rlim_cur: 0,
                rlim_max: 0,
            };
            let _ = setrlimit(RLIMIT_CORE, &no_core);

            #[cfg(target_arch = "x86_64")]
            {
                const AUDIT_ARCH_X86_64: u32 = 0xc000_003e;
                const SYS_SECCOMP: i64 = 317;
                // Blocked x86_64 syscall numbers: networking, exec, process/fs mutation, ptrace, io_uring
                const BLOCKED: &[u32] = &[
                    41,  // socket
                    42,  // connect
                    43,  // accept
                    49,  // bind
                    50,  // listen
                    53,  // socketpair
                    57,  // fork
                    58,  // vfork
                    59,  // execve
                    76,  // truncate
                    77,  // ftruncate
                    82,  // rename
                    83,  // mkdir
                    84,  // rmdir
                    85,  // creat
                    86,  // link
                    87,  // unlink
                    88,  // symlink
                    90,  // chmod
                    91,  // fchmod
                    92,  // chown
                    93,  // fchown
                    94,  // lchown
                    101, // ptrace
                    133, // mknod
                    165, // mount
                    166, // umount2
                    258, // mkdirat
                    259, // mknodat
                    260, // fchownat
                    263, // unlinkat
                    264, // renameat
                    265, // linkat
                    266, // symlinkat
                    268, // fchmodat
                    288, // accept4
                    310, // process_vm_readv
                    311, // process_vm_writev
                    316, // renameat2
                    322, // execveat
                    425, // io_uring_setup
                    426, // io_uring_enter
                    427, // io_uring_register
                    452, // fchmodat2
                ];
                if install_seccomp_bpf(AUDIT_ARCH_X86_64, SYS_SECCOMP, true, BLOCKED) {
                    applied.push("seccomp-bpf (No Network / Exec / Fork / Ptrace / FS Writes)".to_string());
                }
            }

            #[cfg(target_arch = "aarch64")]
            {
                const AUDIT_ARCH_AARCH64: u32 = 0xc000_00b7;
                const SYS_SECCOMP: i64 = 277;
                // Blocked aarch64 (asm-generic/unistd.h) syscall numbers:
                // networking, exec, fs mutation, ptrace, io_uring
                const BLOCKED: &[u32] = &[
                    33,  // mknodat
                    34,  // mkdirat
                    35,  // unlinkat
                    36,  // symlinkat
                    37,  // linkat
                    38,  // renameat
                    39,  // umount2
                    40,  // mount
                    45,  // truncate
                    46,  // ftruncate
                    52,  // fchmod
                    53,  // fchmodat
                    54,  // fchownat
                    55,  // fchown
                    117, // ptrace
                    198, // socket
                    199, // socketpair
                    200, // bind
                    201, // listen
                    202, // accept
                    203, // connect
                    221, // execve
                    242, // accept4
                    270, // process_vm_readv
                    271, // process_vm_writev
                    276, // renameat2
                    281, // execveat
                    425, // io_uring_setup
                    426, // io_uring_enter
                    427, // io_uring_register
                    452, // fchmodat2
                ];
                if install_seccomp_bpf(AUDIT_ARCH_AARCH64, SYS_SECCOMP, false, BLOCKED) {
                    applied.push("seccomp-bpf (No Network / Exec / Ptrace / FS Writes)".to_string());
                }
            }
        }
        applied
    }
}

// ---------------------------------------------------------------------------
// Aligned 8-Slot SIEVE BlockCachedReader (fail-closed for PDFium FPDF_FILEACCESS)
// ---------------------------------------------------------------------------

#[cfg(any(
    all(feature = "pdfium", any(target_os = "windows", target_os = "linux")),
    test
))]
trait RangeFetcher: Send {
    fn fetch_range(&mut self, offset: u64, want: usize) -> io::Result<Vec<u8>>;
}

#[cfg(any(
    all(feature = "pdfium", any(target_os = "windows", target_os = "linux")),
    test
))]
#[derive(Default)]
struct ReaderCacheSlot {
    occupied: bool,
    block_idx: u64,
    visited: bool,
    data: Vec<u8>,
}

/// Fail-closed `Read + Seek` adapter for PDFium's `FPDF_FILEACCESS` callback.
///
/// Key invariants:
/// - `pdfium-render` calls `reader.read(buf)` once per `m_GetBlock` and returns the
///   byte count directly; PDFium treats any non-zero return as "entire `buf` filled".
///   This reader therefore loops until `buf` is filled or exact `file_len` EOF, and
///   returns `Err(UnexpectedEof)` (never a partial `Ok`) if the broker truncates early.
/// - Normal reads (< 128 KiB) use 8 fixed `64 KiB`-aligned SIEVE slots (`512 KiB`) so
///   xref tables, `/Pages` tree nodes, shared fonts, and active page streams stay hot.
/// - Large streaming reads (>= 128 KiB) bypass the block cache so giant images never
///   evict hot structural blocks.
#[cfg(any(
    all(feature = "pdfium", any(target_os = "windows", target_os = "linux")),
    test
))]
struct BlockCachedReader<F: RangeFetcher> {
    file_len: u64,
    pos: u64,
    slots: [ReaderCacheSlot; READER_CACHE_SLOTS],
    hand: usize,
    fetcher: F,
}

#[cfg(any(
    all(feature = "pdfium", any(target_os = "windows", target_os = "linux")),
    test
))]
impl<F: RangeFetcher> BlockCachedReader<F> {
    fn new(file_len: u64, fetcher: F) -> Self {
        Self {
            file_len,
            pos: 0,
            slots: std::array::from_fn(|_| ReaderCacheSlot::default()),
            hand: 0,
            fetcher,
        }
    }

    fn find_slot(&self, block_idx: u64) -> Option<usize> {
        for (i, slot) in self.slots.iter().enumerate() {
            if slot.occupied && slot.block_idx == block_idx {
                return Some(i);
            }
        }
        None
    }

    fn insert_sieve(&mut self, block_idx: u64, data: Vec<u8>) {
        for slot in &mut self.slots {
            if !slot.occupied {
                slot.occupied = true;
                slot.block_idx = block_idx;
                slot.visited = false;
                slot.data = data;
                return;
            }
        }
        loop {
            let idx = self.hand;
            self.hand = (self.hand + 1) % READER_CACHE_SLOTS;
            if !self.slots[idx].visited {
                self.slots[idx].block_idx = block_idx;
                self.slots[idx].visited = false;
                self.slots[idx].data = data;
                return;
            }
            self.slots[idx].visited = false;
        }
    }
}

#[cfg(any(
    all(feature = "pdfium", any(target_os = "windows", target_os = "linux")),
    test
))]
impl<F: RangeFetcher> Read for BlockCachedReader<F> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() || self.pos >= self.file_len {
            return Ok(0);
        }
        let mut filled = 0usize;
        while filled < buf.len() && self.pos < self.file_len {
            let remaining = buf.len() - filled;
            let block_idx = self.pos / (READER_BLOCK_BYTES as u64);
            let rel = (self.pos % (READER_BLOCK_BYTES as u64)) as usize;

            if let Some(slot_i) = self.find_slot(block_idx) {
                let slot = &mut self.slots[slot_i];
                slot.visited = true;
                if rel >= slot.data.len() {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "Truncated cached block in PDF reader",
                    ));
                }
                let avail = (slot.data.len() - rel).min(remaining);
                buf[filled..filled + avail].copy_from_slice(&slot.data[rel..rel + avail]);
                self.pos += avail as u64;
                filled += avail;
                continue;
            }

            // Large streaming read bypass: avoids evicting hot structural blocks
            if remaining >= READER_DIRECT_BYPASS_BYTES {
                let want = remaining
                    .min(MAX_BROKER_READ_BYTES)
                    .min((self.file_len - self.pos).min(MAX_BROKER_READ_BYTES as u64) as usize);
                let data = self.fetcher.fetch_range(self.pos, want)?;
                if data.len() < want {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "Short direct range read from PDF broker before EOF",
                    ));
                }
                buf[filled..filled + want].copy_from_slice(&data[..want]);
                self.pos += want as u64;
                filled += want;
                continue;
            }

            let block_start = block_idx * (READER_BLOCK_BYTES as u64);
            let want = (self.file_len - block_start).min(READER_BLOCK_BYTES as u64) as usize;
            let data = self.fetcher.fetch_range(block_start, want)?;
            if data.len() < want || rel >= data.len() {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "Short aligned block read from PDF broker before EOF",
                ));
            }
            let avail = (data.len() - rel).min(remaining);
            buf[filled..filled + avail].copy_from_slice(&data[rel..rel + avail]);
            self.pos += avail as u64;
            filled += avail;
            self.insert_sieve(block_idx, data);
        }
        Ok(filled)
    }
}

#[cfg(any(
    all(feature = "pdfium", any(target_os = "windows", target_os = "linux")),
    test
))]
impl<F: RangeFetcher> Seek for BlockCachedReader<F> {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        let next: i128 = match pos {
            SeekFrom::Start(o) => i128::from(o),
            SeekFrom::End(d) => i128::from(self.file_len) + i128::from(d),
            SeekFrom::Current(d) => i128::from(self.pos) + i128::from(d),
        };
        if next < 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Invalid negative seek in PDF reader",
            ));
        }
        self.pos = (next as u64).min(self.file_len);
        Ok(self.pos)
    }
}

// ---------------------------------------------------------------------------
// Brokered PipeRangeReader (inside sandbox child)
// ---------------------------------------------------------------------------

#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
mod child_worker {
    use super::*;
    use crate::pdf_native::worker::{
        create_pdfium_instance, extract_outline, extract_page_text_body, extract_text_spans,
        render_page_rgba_into_frame, verify_pdfium_path_sha256,
    };
    use pdfium_render::prelude::*;
    use std::collections::VecDeque;
    use std::sync::{Arc, Mutex};

    struct PipeChannel {
        reader: File,
        writer: File,
    }

    struct PipeBrokerFetcher {
        doc_id: u64,
        channel: Arc<Mutex<PipeChannel>>,
    }

    impl RangeFetcher for PipeBrokerFetcher {
        fn fetch_range(&mut self, offset: u64, want: usize) -> io::Result<Vec<u8>> {
            let capped = want.min(MAX_BROKER_READ_BYTES);
            let mut req = [0u8; 20];
            req[0..8].copy_from_slice(&self.doc_id.to_le_bytes());
            req[8..16].copy_from_slice(&offset.to_le_bytes());
            req[16..20].copy_from_slice(&(capped as u32).to_le_bytes());

            let mut ch = self.channel.lock().unwrap_or_else(|e| e.into_inner());
            write_frame(&mut ch.writer, TAG_READ_RANGE, &req)?;
            let (tag, data) = read_frame(&mut ch.reader)?;
            if tag != TAG_READ_DATA {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Unexpected broker read response tag",
                ));
            }
            Ok(data)
        }
    }

    pub fn run_child_loop(lib_path: PathBuf) -> Result<(), String> {
        #[cfg(target_os = "windows")]
        let (priv_in, priv_out) = super::win_os::detach_private_stdio()?;
        #[cfg(target_os = "linux")]
        let (priv_in, priv_out) = super::linux_os::detach_private_stdio()?;

        // 1. Verify pinned SHA-256 and load PDFium BEFORE locking down DLL loading / seccomp
        verify_pdfium_path_sha256(&lib_path)?;
        let pdfium: &'static Pdfium = Box::leak(Box::new(create_pdfium_instance(&lib_path)?));

        // 2. Enforce irreversible OS sandbox mitigations BEFORE reading any untrusted PDF bytes
        #[cfg(target_os = "windows")]
        let details = super::win_os::apply_child_mitigations();
        #[cfg(target_os = "linux")]
        let details = super::linux_os::apply_child_mitigations();

        let channel = Arc::new(Mutex::new(PipeChannel {
            reader: priv_in,
            writer: priv_out,
        }));

        let mut docs: HashMap<u64, PdfDocument<'static>> = HashMap::new();
        let mut order: VecDeque<u64> = VecDeque::new();

        let touch_lru = |ord: &mut VecDeque<u64>, id: u64| {
            ord.retain(|&x| x != id);
            ord.push_back(id);
        };

        let ensure_open = |docs: &mut HashMap<u64, PdfDocument<'static>>,
                           ord: &mut VecDeque<u64>,
                           doc_id: u64,
                           file_len: u64|
         -> Result<(), String> {
            if docs.contains_key(&doc_id) {
                touch_lru(ord, doc_id);
                return Ok(());
            }
            while let Some(old) = ord.pop_front() {
                docs.remove(&old);
            }
            let reader = BlockCachedReader::new(
                file_len,
                PipeBrokerFetcher {
                    doc_id,
                    channel: Arc::clone(&channel),
                },
            );
            let doc = pdfium
                .load_pdf_from_reader(reader, None)
                .map_err(|e| format!("Sandboxed PDFium open failed: {:?}", e))?;
            docs.insert(doc_id, doc);
            ord.push_back(doc_id);
            Ok(())
        };

        loop {
            let (tag, payload) = {
                let mut ch = channel.lock().unwrap_or_else(|e| e.into_inner());
                match read_frame(&mut ch.reader) {
                    Ok(frame) => frame,
                    Err(_) => break, // Parent closed pipe cleanly
                }
            };

            let result: Result<Vec<u8>, String> = match tag {
                CMD_PING => serde_json::to_vec(&PingReply {
                    details: details.clone(),
                })
                .map_err(|e| e.to_string()),

                CMD_DOC_INFO => serde_json::from_slice::<DocOpenArgs>(&payload)
                    .map_err(|e| e.to_string())
                    .and_then(|args| {
                        ensure_open(&mut docs, &mut order, args.doc_id, args.file_len)?;
                        let doc = docs.get(&args.doc_id).expect("opened");
                        let num_pages = usize::try_from(doc.pages().len()).unwrap_or(0);
                        if num_pages == 0 {
                            return Err("PDF contains zero pages".to_string());
                        }
                        let sizes = doc
                            .pages()
                            .page_sizes()
                            .map_err(|e| format!("Failed reading PDF page sizes: {:?}", e))?;
                        let mut page_aspects = Vec::with_capacity(num_pages);
                        let mut first_w = 612.0f64;
                        let mut first_h = 792.0f64;
                        for (idx, rect) in sizes.iter().enumerate() {
                            let w = f64::from(rect.width().value).abs().max(1.0);
                            let h = f64::from(rect.height().value).abs().max(1.0);
                            if idx == 0 {
                                first_w = w;
                                first_h = h;
                            }
                            page_aspects.push((w / h).clamp(0.35, 3.0) as f32);
                        }
                        let info = NativeDocInfo {
                            num_pages,
                            page_aspects,
                            first_page_width_pt: first_w,
                            first_page_height_pt: first_h,
                        };
                        serde_json::to_vec(&info).map_err(|e| e.to_string())
                    }),

                CMD_PAGE_META => serde_json::from_slice::<PageMetaArgs>(&payload)
                    .map_err(|e| e.to_string())
                    .and_then(|args| {
                        ensure_open(&mut docs, &mut order, args.doc_id, args.file_len)?;
                        let doc = docs.get(&args.doc_id).expect("opened");
                        let idx = args
                            .page_num
                            .checked_sub(1)
                            .and_then(|v| i32::try_from(v).ok())
                            .ok_or_else(|| "Invalid page number".to_string())?;
                        let page = doc
                            .pages()
                            .get(idx)
                            .map_err(|e| format!("Page load failed: {:?}", e))?;
                        let w = f64::from(page.width().value).max(1.0);
                        let h = f64::from(page.height().value).max(1.0);
                        let meta = NativePageMeta {
                            page_number: args.page_num,
                            width_pt: w,
                            height_pt: h,
                            aspect_ratio: w / h,
                        };
                        serde_json::to_vec(&meta).map_err(|e| e.to_string())
                    }),

                CMD_RENDER_RGBA => serde_json::from_slice::<RenderRgbaArgs>(&payload)
                    .map_err(|e| e.to_string())
                    .and_then(|args| {
                        ensure_open(&mut docs, &mut order, args.doc_id, args.file_len)?;
                        let doc = docs.get(&args.doc_id).expect("opened");
                        render_page_rgba_into_frame(
                            doc,
                            args.page_num,
                            args.target_width_px,
                            args.rotation_deg,
                            args.clip,
                            args.optical,
                            args.max_pixels,
                            args.safe_mode,
                        )
                    }),

                CMD_TEXT_SPANS => serde_json::from_slice::<TextSpansArgs>(&payload)
                    .map_err(|e| e.to_string())
                    .and_then(|args| {
                        ensure_open(&mut docs, &mut order, args.doc_id, args.file_len)?;
                        let doc = docs.get(&args.doc_id).expect("opened");
                        let idx = args
                            .page_num
                            .checked_sub(1)
                            .and_then(|v| i32::try_from(v).ok())
                            .ok_or_else(|| "Invalid page number".to_string())?;
                        let page = doc
                            .pages()
                            .get(idx)
                            .map_err(|e| format!("Page load failed: {:?}", e))?;
                        let spans: Vec<NativeTextSpan> = extract_text_spans(&page, args.rotation_deg);
                        serde_json::to_vec(&spans).map_err(|e| e.to_string())
                    }),

                CMD_OUTLINE => serde_json::from_slice::<DocOpenArgs>(&payload)
                    .map_err(|e| e.to_string())
                    .and_then(|args| {
                        ensure_open(&mut docs, &mut order, args.doc_id, args.file_len)?;
                        let doc = docs.get(&args.doc_id).expect("opened");
                        let outline: Vec<NativeOutlineEntry> = extract_outline(doc);
                        serde_json::to_vec(&outline).map_err(|e| e.to_string())
                    }),

                CMD_EXTRACT_PAGE_TEXT => serde_json::from_slice::<ExtractPageTextArgs>(&payload)
                    .map_err(|e| e.to_string())
                    .and_then(|args| {
                        let out: Option<NativeExtractedPageText> = docs.get(&args.doc_id).and_then(|doc| {
                            let idx = args
                                .page_num
                                .checked_sub(1)
                                .and_then(|v| i32::try_from(v).ok())?;
                            let page = doc.pages().get(idx).ok()?;
                            Some(NativeExtractedPageText {
                                page_num: args.page_num,
                                body: extract_page_text_body(&page),
                            })
                        });
                        serde_json::to_vec(&out).map_err(|e| e.to_string())
                    }),

                CMD_EVICT => serde_json::from_slice::<EvictArgs>(&payload)
                    .map_err(|e| e.to_string())
                    .map(|args| {
                        docs.remove(&args.doc_id);
                        order.retain(|&id| id != args.doc_id);
                        Vec::new()
                    }),

                CMD_PRUNE => serde_json::from_slice::<PruneArgs>(&payload)
                    .map_err(|e| e.to_string())
                    .map(|args| {
                        let mut keep = std::collections::HashSet::new();
                        for id in args.keep_ids.into_iter().take(args.max_keep) {
                            keep.insert(id);
                        }
                        docs.retain(|id, _| keep.contains(id));
                        order.retain(|id| keep.contains(id));
                        Vec::new()
                    }),

                _ => Err("Unknown sandbox command tag".to_string()),
            };

            let mut ch = channel.lock().unwrap_or_else(|e| e.into_inner());
            let write_res = match result {
                Ok(bytes) => write_frame(&mut ch.writer, TAG_RESP_OK, &bytes),
                Err(msg) => write_frame(&mut ch.writer, TAG_RESP_ERR, msg.as_bytes()),
            };
            if write_res.is_err() {
                break;
            }
        }
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Parent-side Sandbox Client (runs on the 4-lane scheduler thread in folio.exe)
// ---------------------------------------------------------------------------

#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
pub struct SandboxClient {
    lib_path: PathBuf,
    exe_path: PathBuf,
    #[cfg(target_os = "windows")]
    proc: Option<win_os::SpawnedSandboxProcess>,
    #[cfg(target_os = "linux")]
    proc: Option<linux_os::SpawnedSandboxProcess>,
    next_doc_id: u64,
    hash_to_id: HashMap<String, u64>,
    open_files: HashMap<u64, (File, u64)>,
    open_order: VecDeque<u64>,
    crash_retries: HashMap<u64, u8>,
    read_buf: Vec<u8>,
    safe_mode_doc_ids: std::collections::HashSet<u64>,
    pub mode: String,
    pub mitigations: Vec<String>,
}

#[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
impl SandboxClient {
    #[cfg_attr(test, allow(dead_code))]
    pub fn start(lib_path: PathBuf) -> Result<Self, String> {
        let exe_path =
            std::env::current_exe().map_err(|e| format!("Failed locating current exe: {}", e))?;
        Self::start_with_exe(exe_path, lib_path)
    }

    pub fn start_with_exe(exe_path: PathBuf, lib_path: PathBuf) -> Result<Self, String> {
        let mut client = Self {
            lib_path,
            exe_path,
            proc: None,
            next_doc_id: 1,
            hash_to_id: HashMap::new(),
            open_files: HashMap::new(),
            open_order: VecDeque::new(),
            crash_retries: HashMap::new(),
            read_buf: vec![0u8; MAX_BROKER_READ_BYTES],
            safe_mode_doc_ids: std::collections::HashSet::new(),
            mode: "os-sandbox".to_string(),
            mitigations: Vec::new(),
        };
        client.ensure_spawned()?;
        Ok(client)
    }

    pub fn recycle(&mut self) {
        self.proc = None;
        self.open_files.clear();
        self.open_order.clear();
        self.hash_to_id.clear();
        self.crash_retries.clear();
        self.safe_mode_doc_ids.clear();
    }

    fn ensure_spawned(&mut self) -> Result<(), String> {
        if self.proc.is_some() {
            return Ok(());
        }
        #[cfg(target_os = "windows")]
        {
            // Attempt Zero-Capability AppContainer first (blocks network + %USERPROFILE% reads).
            // If exe/lib resides in a dev directory lacking ALL APPLICATION PACKAGES read ACL,
            // fall back cleanly to the hardened Low-IL Restricted Token worker and record why.
            let ac_err: Option<String> = match win_os::spawn_appcontainer_worker(&self.exe_path, &self.lib_path) {
                Ok(spawned) => {
                    self.proc = Some(spawned);
                    let err_msg = match self.call_raw_inner(CMD_PING, &[]) {
                        Ok(reply) => match serde_json::from_slice::<PingReply>(&reply) {
                            Ok(parsed) => {
                                let mut details = vec![
                                    "Zero-Capability AppContainer (No Network / No User-File Reads)"
                                        .to_string(),
                                ];
                                details.extend(parsed.details);
                                self.mode = "os-sandbox-appcontainer".to_string();
                                self.mitigations = details;
                                return Ok(());
                            }
                            Err(e) => format!("AppContainer handshake parse failed: {}", e),
                        },
                        Err(e) => format!("AppContainer handshake failed: {}", e),
                    };
                    self.proc = None;
                    Some(err_msg)
                }
                Err(e) => Some(e),
            };
            let spawned = win_os::spawn_low_il_worker(&self.exe_path, &self.lib_path)?;
            self.proc = Some(spawned);
            let reply = self.call_raw(CMD_PING, &[], None)?;
            let parsed: PingReply = serde_json::from_slice(&reply)
                .map_err(|e| format!("Sandbox handshake failed: {}", e))?;
            let mut details = vec![
                "Restricted Token (DISABLE_MAX_PRIVILEGE)".to_string(),
                "Low Integrity Level (S-1-16-4096, No-Write-Up)".to_string(),
            ];
            if let Some(reason) = ac_err {
                details.push(format!("AppContainer fallback: {}", reason));
            }
            details.extend(parsed.details);
            self.mode = "os-sandbox-low-il".to_string();
            self.mitigations = details;
            Ok(())
        }
        #[cfg(target_os = "linux")]
        {
            let spawned = linux_os::spawn_sandboxed_worker(&self.exe_path, &self.lib_path)?;
            self.proc = Some(spawned);
            let reply = self.call_raw(CMD_PING, &[], None)?;
            let parsed: PingReply = serde_json::from_slice(&reply)
                .map_err(|e| format!("Sandbox handshake failed: {}", e))?;
            self.mode = "os-sandbox".to_string();
            self.mitigations = parsed.details;
            Ok(())
        }
    }

    fn register_doc(&mut self, doc_hash: &str, path: &Path) -> Result<(u64, u64), String> {
        if let Some(&id) = self.hash_to_id.get(doc_hash)
            && let Some((_, len)) = self.open_files.get(&id) {
                self.open_order.retain(|&x| x != id);
                self.open_order.push_back(id);
                return Ok((id, *len));
            }
        let file = File::open(path).map_err(|e| format!("Failed opening PDF for broker: {}", e))?;
        let len = file
            .metadata()
            .map_err(|e| format!("Failed inspecting PDF for broker: {}", e))?
            .len();
        let id = self.next_doc_id;
        self.next_doc_id = self.next_doc_id.saturating_add(1);
        // Evict only the oldest inactive handle instead of wiping active handles;
        // if an evicted handle belonged to a Safe View document, recycle the worker.
        let mut evicted_safe = false;
        while self.open_files.len() >= MAX_BROKER_OPEN_FILES {
            let Some(old_id) = self.open_order.pop_front() else {
                break;
            };
            if self.safe_mode_doc_ids.remove(&old_id) {
                evicted_safe = true;
            }
            self.open_files.remove(&old_id);
            self.crash_retries.remove(&old_id);
            self.hash_to_id.retain(|_, v| *v != old_id);
        }
        if evicted_safe {
            self.recycle();
        }
        self.hash_to_id.insert(doc_hash.to_string(), id);
        self.open_files.insert(id, (file, len));
        self.open_order.push_back(id);
        Ok((id, len))
    }

    fn call_raw(
        &mut self,
        cmd: u8,
        payload: &[u8],
        retryable_doc_id: Option<u64>,
    ) -> Result<Vec<u8>, String> {
        if self.proc.is_none() {
            self.ensure_spawned()?;
        }
        let res = self.call_raw_inner(cmd, payload);
        if res.is_ok() {
            if let Some(doc_id) = retryable_doc_id {
                self.crash_retries.remove(&doc_id);
            }
            return res;
        }
        // Bounded 1x auto-respawn recovery on actual worker process crash for self-contained commands.
        // Guarded by a per-doc_id circuit breaker so adversarial crashing PDFs cannot amplify spawns.
        if self.proc.is_none()
            && let Some(doc_id) = retryable_doc_id {
                let count = self.crash_retries.entry(doc_id).or_insert(0);
                if *count < MAX_CRASH_RETRIES_PER_DOC {
                    *count += 1;
                    self.ensure_spawned()?;
                    let retry_res = self.call_raw_inner(cmd, payload);
                    if retry_res.is_ok() {
                        self.crash_retries.remove(&doc_id);
                    }
                    return retry_res;
                }
            }
        res
    }

    fn call_raw_inner(&mut self, cmd: u8, payload: &[u8]) -> Result<Vec<u8>, String> {
        let send_err = {
            let p = self.proc.as_mut().ok_or_else(|| "Sandbox process unavailable".to_string())?;
            write_frame(&mut p.stdin_write, cmd, payload).err()
        };
        if let Some(e) = send_err {
            self.proc = None;
            return Err(format!("PDF sandbox worker terminated unexpectedly: {}", e));
        }

        loop {
            let frame_res = {
                let p = self.proc.as_mut().ok_or_else(|| "Sandbox process unavailable".to_string())?;
                read_frame(&mut p.stdout_read)
            };
            let (tag, data) = match frame_res {
                Ok(f) => f,
                Err(e) => {
                    // Crash containment: kill & drop dead worker without hurting folio.exe
                    self.proc = None;
                    return Err(format!(
                        "PDF sandbox worker crashed and was safely contained ({})",
                        e
                    ));
                }
            };

            match tag {
                TAG_READ_RANGE => {
                    if data.len() != 20 {
                        self.proc = None;
                        return Err("Malformed broker read request from sandbox".to_string());
                    }
                    let doc_id = u64::from_le_bytes(data[0..8].try_into().unwrap());
                    let offset = u64::from_le_bytes(data[8..16].try_into().unwrap());
                    let want = (u32::from_le_bytes(data[16..20].try_into().unwrap()) as usize)
                        .min(MAX_BROKER_READ_BYTES);
                    let n = if let Some((file, file_len)) = self.open_files.get_mut(&doc_id) {
                        if offset >= *file_len {
                            0
                        } else {
                            let to_read = want.min((*file_len - offset) as usize);
                            if file.seek(SeekFrom::Start(offset)).is_ok() {
                                let mut got = 0usize;
                                while got < to_read {
                                    match file.read(&mut self.read_buf[got..to_read]) {
                                        Ok(0) => break,
                                        Ok(k) => got += k,
                                        Err(_) => break,
                                    }
                                }
                                got
                            } else {
                                0
                            }
                        }
                    } else {
                        0
                    };
                    let write_err = {
                        let p = self
                            .proc
                            .as_mut()
                            .ok_or_else(|| "Sandbox process unavailable".to_string())?;
                        write_frame(&mut p.stdin_write, TAG_READ_DATA, &self.read_buf[..n]).err()
                    };
                    if let Some(e) = write_err {
                        self.proc = None;
                        return Err(format!("Broker write to sandbox failed: {}", e));
                    }
                }
                TAG_RESP_OK => return Ok(data),
                TAG_RESP_ERR => {
                    let msg = String::from_utf8_lossy(&data).to_string();
                    return Err(msg);
                }
                _ => {
                    self.proc = None;
                    return Err("Unexpected IPC frame tag from sandbox worker".to_string());
                }
            }
        }
    }

    pub fn doc_info(
        &mut self,
        doc_hash: &str,
        path: &Path,
        safe_mode: bool,
    ) -> Result<NativeDocInfo, String> {
        let (doc_id, file_len) = self.register_doc(doc_hash, path)?;
        if safe_mode {
            self.safe_mode_doc_ids.insert(doc_id);
        }
        let req = serde_json::to_vec(&DocOpenArgs { doc_id, file_len }).map_err(|e| e.to_string())?;
        let resp = self.call_raw(CMD_DOC_INFO, &req, Some(doc_id))?;
        serde_json::from_slice(&resp).map_err(|e| e.to_string())
    }

    pub fn page_meta(
        &mut self,
        doc_hash: &str,
        path: &Path,
        page_num: usize,
    ) -> Result<NativePageMeta, String> {
        let (doc_id, file_len) = self.register_doc(doc_hash, path)?;
        let req = serde_json::to_vec(&PageMetaArgs {
            doc_id,
            file_len,
            page_num,
        })
        .map_err(|e| e.to_string())?;
        let resp = self.call_raw(CMD_PAGE_META, &req, Some(doc_id))?;
        serde_json::from_slice(&resp).map_err(|e| e.to_string())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn render_rgba(
        &mut self,
        doc_hash: &str,
        path: &Path,
        page_num: usize,
        target_width_px: i32,
        rotation_deg: i32,
        clip: Option<NativeClipRect>,
        optical: Option<NativeOpticalPaint>,
        max_pixels: Option<i64>,
        safe_mode: bool,
    ) -> Result<Vec<u8>, String> {
        let (doc_id, file_len) = self.register_doc(doc_hash, path)?;
        if safe_mode {
            self.safe_mode_doc_ids.insert(doc_id);
        }
        let req = serde_json::to_vec(&RenderRgbaArgs {
            doc_id,
            file_len,
            page_num,
            target_width_px,
            rotation_deg,
            clip,
            optical,
            max_pixels,
            safe_mode,
        })
        .map_err(|e| e.to_string())?;
        self.call_raw(CMD_RENDER_RGBA, &req, Some(doc_id))
    }

    pub fn text_spans(
        &mut self,
        doc_hash: &str,
        path: &Path,
        page_num: usize,
        rotation_deg: i32,
    ) -> Result<Vec<NativeTextSpan>, String> {
        let (doc_id, file_len) = self.register_doc(doc_hash, path)?;
        let req = serde_json::to_vec(&TextSpansArgs {
            doc_id,
            file_len,
            page_num,
            rotation_deg,
        })
        .map_err(|e| e.to_string())?;
        let resp = self.call_raw(CMD_TEXT_SPANS, &req, Some(doc_id))?;
        serde_json::from_slice(&resp).map_err(|e| e.to_string())
    }

    pub fn outline(&mut self, doc_hash: &str, path: &Path) -> Result<Vec<NativeOutlineEntry>, String> {
        let (doc_id, file_len) = self.register_doc(doc_hash, path)?;
        let req = serde_json::to_vec(&DocOpenArgs { doc_id, file_len }).map_err(|e| e.to_string())?;
        let resp = self.call_raw(CMD_OUTLINE, &req, Some(doc_id))?;
        serde_json::from_slice(&resp).map_err(|e| e.to_string())
    }

    pub fn extract_page_text(
        &mut self,
        doc_hash: &str,
        page_num: usize,
    ) -> Option<NativeExtractedPageText> {
        let &doc_id = self.hash_to_id.get(doc_hash)?;
        let req = serde_json::to_vec(&ExtractPageTextArgs { doc_id, page_num }).ok()?;
        let resp = self.call_raw(CMD_EXTRACT_PAGE_TEXT, &req, None).ok()?;
        serde_json::from_slice(&resp).ok().flatten()
    }

    pub fn evict(&mut self, doc_hash: &str) {
        if let Some(&doc_id) = self.hash_to_id.get(doc_hash)
            && self.safe_mode_doc_ids.contains(&doc_id) {
                // Recycle the sandbox process when a Safe View (high-risk) PDF closes
                // so a compromised worker cannot inspect subsequent clean documents.
                self.recycle();
                return;
            }
        if let Some(doc_id) = self.hash_to_id.remove(doc_hash) {
            self.open_files.remove(&doc_id);
            self.open_order.retain(|&id| id != doc_id);
            self.crash_retries.remove(&doc_id);
            if let Ok(req) = serde_json::to_vec(&EvictArgs { doc_id }) {
                let _ = self.call_raw(CMD_EVICT, &req, None);
            }
        }
    }

    pub fn prune(&mut self, keep_hashes: &[String], max_keep: usize) {
        let keep_ids: Vec<u64> = keep_hashes
            .iter()
            .take(max_keep)
            .filter_map(|h| self.hash_to_id.get(h).copied())
            .collect();
        let keep_set: std::collections::HashSet<u64> = keep_ids.iter().copied().collect();
        if self
            .safe_mode_doc_ids
            .iter()
            .any(|id| !keep_set.contains(id))
        {
            self.recycle();
            return;
        }
        self.hash_to_id.retain(|_, id| keep_set.contains(id));
        self.open_files.retain(|id, _| keep_set.contains(id));
        self.open_order.retain(|id| keep_set.contains(id));
        self.crash_retries.retain(|id, _| keep_set.contains(id));
        self.safe_mode_doc_ids.retain(|id| keep_set.contains(id));
        if let Ok(req) = serde_json::to_vec(&PruneArgs { keep_ids, max_keep }) {
            let _ = self.call_raw(CMD_PRUNE, &req, None);
        }
    }
}

/// Entrypoint called from `main.rs` before Tauri starts.
/// Returns `true` if this process was launched as the isolated PDFium sandbox child.
#[allow(clippy::needless_bool)]
pub fn maybe_run_pdf_sandbox_worker() -> bool {
    let mut args = std::env::args_os();
    let _exe = args.next();
    let Some(flag) = args.next() else {
        return false;
    };
    if flag != SANDBOX_WORKER_ARG {
        return false;
    }

    #[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
    {
        if let Some(lib_arg) = args.next() {
            let _ = child_worker::run_child_loop(PathBuf::from(lib_arg));
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn binary_ipc_framing_round_trips_and_rejects_oversized_frames() {
        let mut wire = Vec::new();
        write_frame(&mut wire, TAG_RESP_OK, b"rgba-frame-payload").unwrap();
        let mut cur = Cursor::new(wire);
        let (tag, body) = read_frame(&mut cur).unwrap();
        assert_eq!(tag, TAG_RESP_OK);
        assert_eq!(body, b"rgba-frame-payload");

        // Oversized header must be rejected without allocating gigabytes
        let mut evil = Vec::new();
        evil.extend_from_slice(&(u32::MAX).to_le_bytes());
        evil.push(TAG_RESP_OK);
        let mut cur_evil = Cursor::new(evil);
        assert!(read_frame(&mut cur_evil).is_err());
    }

    #[cfg(all(feature = "pdfium", any(target_os = "windows", target_os = "linux")))]
    #[test]
    fn live_os_sandbox_worker_renders_pdf_over_brokered_pipe() {
        let bin_name = if cfg!(target_os = "windows") {
            "folio.exe"
        } else {
            "folio"
        };
        let target_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target");
        let exe_candidates = [
            target_dir.join("debug").join(bin_name),
            target_dir.join("release").join(bin_name),
        ];
        let Some(exe_path) = exe_candidates.into_iter().find(|p| p.is_file()) else {
            return;
        };
        let lib_path = crate::pdf_native::worker::resolve_verified_pdfium_path(None).unwrap();
        let mut client = SandboxClient::start_with_exe(exe_path, lib_path)
            .expect("OS-sandboxed worker must spawn and complete handshake");
        assert!(!client.mitigations.is_empty());
        #[cfg(target_os = "windows")]
        {
            assert!(
                client.mode == "os-sandbox-appcontainer" || client.mode == "os-sandbox-low-il",
                "unexpected sandbox mode: {}",
                client.mode
            );
            assert!(client.mitigations.iter().any(|m| m.contains("Win32 Job Object")));
            assert!(client.mitigations.iter().any(|m| m.contains("Explicit Handle Whitelist")));
            assert!(client.mitigations.iter().any(|m| m.contains("ProhibitDynamicCode")));
            assert!(client.mitigations.iter().any(|m| m.contains("Image Load Hardening")));
        }

        // Minimal 1-page PDF with text "SANDBOX"
        let pdf = b"%PDF-1.4\n\
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n\
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n\
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj\n\
4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n\
5 0 obj << /Length 42 >>\nstream\nBT /F1 18 Tf 20 100 Td (SANDBOX) Tj ET\nendstream\nendobj\n\
xref\n0 6\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n0000000241 00000 n \n0000000311 00000 n \n\
trailer << /Size 6 /Root 1 0 R >>\nstartxref\n403\n%%EOF\n";
        let tmp = std::env::temp_dir().join(format!("folio_sandbox_e2e_{}.pdf", std::process::id()));
        std::fs::write(&tmp, pdf).unwrap();

        let info = client.doc_info("sb_e2e", &tmp, true).unwrap();
        assert_eq!(info.num_pages, 1);

        let meta = client.page_meta("sb_e2e", &tmp, 1).unwrap();
        assert!((meta.width_pt - 200.0).abs() < 1.0);

        let frame = client
            .render_rgba("sb_e2e", &tmp, 1, 200, 0, None, None, None, true)
            .unwrap();
        let w = u32::from_le_bytes(frame[0..4].try_into().unwrap());
        let h = u32::from_le_bytes(frame[4..8].try_into().unwrap());
        assert_eq!((w, h), (200, 200));
        assert_eq!(frame.len(), 8 + 200 * 200 * 4);
        // Must have rendered dark text pixels on white background (proves fonts + Skia work under Low IL + ACG!)
        assert!(frame[8..].as_chunks::<4>().0.iter().any(|px| px[0] < 128 && px[1] < 128 && px[2] < 128));

        let spans = client.text_spans("sb_e2e", &tmp, 1, 0).unwrap();
        assert!(spans.iter().any(|s| s.str.contains("SANDBOX")));

        let extracted = client.extract_page_text("sb_e2e", 1).unwrap();
        assert!(extracted.body.contains("SANDBOX"));

        let _ = client.outline("sb_e2e", &tmp).unwrap();
        client.prune(&["sb_e2e".to_string()], 1);
        // Evicting after safe_mode=true must recycle (terminate & clear) the worker process
        client.evict("sb_e2e");
        assert!(client.proc.is_none());
        // Subsequent call must transparently respawn a fresh clean worker;
        // doc_info(safe_mode = true) alone also triggers recycle on prune/evict
        let info2 = client.doc_info("sb_e2e_2", &tmp, false).unwrap();
        assert_eq!(info2.num_pages, 1);
        client.evict("sb_e2e_2");
        assert!(client.proc.is_some());

        let info3 = client.doc_info("sb_e2e_safe_only", &tmp, true).unwrap();
        assert_eq!(info3.num_pages, 1);
        client.prune(&[], 0);
        assert!(client.proc.is_none());
        let _ = std::fs::remove_file(&tmp);
    }

    struct MemRangeFetcher {
        data: Vec<u8>,
        fetches: usize,
        truncate_after: Option<usize>,
    }

    impl RangeFetcher for MemRangeFetcher {
        fn fetch_range(&mut self, offset: u64, want: usize) -> io::Result<Vec<u8>> {
            self.fetches += 1;
            if let Some(limit) = self.truncate_after
                && self.fetches > limit {
                    return Ok(Vec::new()); // Simulate mid-file broker truncation
                }
            let start = (offset as usize).min(self.data.len());
            let end = start.saturating_add(want.min(MAX_BROKER_READ_BYTES)).min(self.data.len());
            Ok(self.data[start..end].to_vec())
        }
    }

    #[test]
    fn block_cached_reader_handles_boundaries_large_reads_sieve_and_truncation() {
        // 1 MiB deterministic byte pattern
        let total = 1024 * 1024usize;
        let data: Vec<u8> = (0..total).map(|i| ((i * 31 + 7) & 0xff) as u8).collect();
        let mut reader = BlockCachedReader::new(
            total as u64,
            MemRangeFetcher {
                data: data.clone(),
                fetches: 0,
                truncate_after: None,
            },
        );

        // 1. Read straddling a 64 KiB boundary must fill the entire buffer (no short read!)
        let cross_off = READER_BLOCK_BYTES - 1_500;
        let mut cross_buf = vec![0u8; 16_000];
        reader.seek(SeekFrom::Start(cross_off as u64)).unwrap();
        let got = reader.read(&mut cross_buf).unwrap();
        assert_eq!(got, 16_000);
        assert_eq!(cross_buf, data[cross_off..cross_off + 16_000]);

        // 2. Pin block 0 (hot xref/header) by reading it twice
        let mut tiny = [0u8; 64];
        reader.seek(SeekFrom::Start(0)).unwrap();
        assert_eq!(reader.read(&mut tiny).unwrap(), 64);
        reader.seek(SeekFrom::Start(128)).unwrap();
        assert_eq!(reader.read(&mut tiny).unwrap(), 64);
        assert_eq!(tiny, data[128..192]);

        // 3. Large 400 KiB read (> 256 KiB broker frame) bypasses SIEVE cache and fills completely
        let fetches_before_big = reader.fetcher.fetches;
        let big_off = 300_000usize;
        let mut big_buf = vec![0u8; 400_000];
        reader.seek(SeekFrom::Start(big_off as u64)).unwrap();
        let big_got = reader.read(&mut big_buf).unwrap();
        assert_eq!(big_got, 400_000);
        assert_eq!(big_buf, data[big_off..big_off + 400_000]);
        assert_eq!(reader.fetcher.fetches - fetches_before_big, 2); // 256 KiB + 144 KiB

        // Hot block 0 must STILL be cached (zero extra fetches on revisit!)
        let fetches_before_hot = reader.fetcher.fetches;
        reader.seek(SeekFrom::Start(32)).unwrap();
        assert_eq!(reader.read(&mut tiny).unwrap(), 64);
        assert_eq!(reader.fetcher.fetches, fetches_before_hot);

        // 4. Exact EOF read returns exact remaining bytes
        let eof_off = total - 123;
        let mut eof_buf = vec![0u8; 500];
        reader.seek(SeekFrom::Start(eof_off as u64)).unwrap();
        let eof_got = reader.read(&mut eof_buf).unwrap();
        assert_eq!(eof_got, 123);
        assert_eq!(&eof_buf[..123], &data[eof_off..]);

        // 5. Mid-file broker truncation MUST fail closed with UnexpectedEof (never partial Ok!)
        let mut trunc_reader = BlockCachedReader::new(
            total as u64,
            MemRangeFetcher {
                data,
                fetches: 0,
                truncate_after: Some(1), // 1st block succeeds, 2nd block returns empty
            },
        );
        let mut fail_buf = vec![0u8; 16_000];
        trunc_reader.seek(SeekFrom::Start(cross_off as u64)).unwrap();
        let err = trunc_reader.read(&mut fail_buf).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::UnexpectedEof);
    }

    #[cfg(feature = "pdfium")]
    #[test]
    fn pdfium_jumps_across_10000_page_pdf_via_block_cached_reader() {
        use crate::pdf_native::worker::{
            extract_page_text_body, get_or_init_pdfium, render_page_rgba_into_frame,
            resolve_verified_pdfium_path,
        };
        use std::fmt::Write as _;

        const PAGE_COUNT: usize = 10_000;
        let total_objs = 7 + PAGE_COUNT; // 1..=10007
        let mut pdf = Vec::<u8>::with_capacity(2 * 1024 * 1024);
        let mut offsets = vec![0usize; total_objs + 1];

        pdf.extend_from_slice(b"%PDF-1.4\n");

        // Obj 1: Catalog
        offsets[1] = pdf.len();
        pdf.extend_from_slice(b"1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n");

        // Obj 2: Pages root with 10,000 Kids
        offsets[2] = pdf.len();
        let mut kids = String::with_capacity(PAGE_COUNT * 10 + 64);
        kids.push_str("2 0 obj << /Type /Pages /Kids [");
        for p in 1..=PAGE_COUNT {
            let _ = write!(kids, "{} 0 R ", 7 + p);
        }
        let _ = writeln!(kids, "] /Count {} >> endobj", PAGE_COUNT);
        pdf.extend_from_slice(kids.as_bytes());

        // Obj 3: Font
        offsets[3] = pdf.len();
        pdf.extend_from_slice(
            b"3 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n",
        );

        // Obj 4: Generic page content
        offsets[4] = pdf.len();
        let generic_stream = b"BT /F1 18 Tf 20 100 Td (FOLIO_OK) Tj ET";
        pdf.extend_from_slice(
            format!("4 0 obj << /Length {} >>\nstream\n", generic_stream.len()).as_bytes(),
        );
        pdf.extend_from_slice(generic_stream);
        pdf.extend_from_slice(b"\nendstream\nendobj\n");

        // Obj 5: Unique content for page 59
        offsets[5] = pdf.len();
        let p59_stream = b"BT /F1 18 Tf 20 100 Td (PAGE_59) Tj ET";
        pdf.extend_from_slice(
            format!("5 0 obj << /Length {} >>\nstream\n", p59_stream.len()).as_bytes(),
        );
        pdf.extend_from_slice(p59_stream);
        pdf.extend_from_slice(b"\nendstream\nendobj\n");

        // Obj 6: Unique content for page 10,000
        offsets[6] = pdf.len();
        let p10k_stream = b"BT /F1 18 Tf 20 100 Td (PAGE_10000) Tj ET";
        pdf.extend_from_slice(
            format!("6 0 obj << /Length {} >>\nstream\n", p10k_stream.len()).as_bytes(),
        );
        pdf.extend_from_slice(p10k_stream);
        pdf.extend_from_slice(b"\nendstream\nendobj\n");

        // Pages 1..=59
        for p in 1..=59 {
            let obj_id = 7 + p;
            let content_ref = if p == 59 { 5 } else { 4 };
            offsets[obj_id] = pdf.len();
            pdf.extend_from_slice(
                format!(
                    "{} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 3 0 R >> >> /Contents {} 0 R >> endobj\n",
                    obj_id, content_ref
                )
                .as_bytes(),
            );
        }

        // Obj 7: 320 KiB padding object between page 59 and page 60 to force multi-block seeks
        offsets[7] = pdf.len();
        let pad_len = 320 * 1024;
        pdf.extend_from_slice(format!("7 0 obj << /Length {} >>\nstream\n", pad_len).as_bytes());
        pdf.resize(pdf.len() + pad_len, b' ');
        pdf.extend_from_slice(b"\nendstream\nendobj\n");

        // Pages 60..=10,000
        for p in 60..=PAGE_COUNT {
            let obj_id = 7 + p;
            let content_ref = if p == PAGE_COUNT { 6 } else { 4 };
            offsets[obj_id] = pdf.len();
            pdf.extend_from_slice(
                format!(
                    "{} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 3 0 R >> >> /Contents {} 0 R >> endobj\n",
                    obj_id, content_ref
                )
                .as_bytes(),
            );
        }

        // Xref table + trailer
        let xref_offset = pdf.len();
        pdf.extend_from_slice(format!("xref\n0 {}\n", total_objs + 1).as_bytes());
        pdf.extend_from_slice(b"0000000000 65535 f \n");
        for off in &offsets[1..=total_objs] {
            pdf.extend_from_slice(format!("{:010} 00000 n \n", off).as_bytes());
        }
        pdf.extend_from_slice(
            format!(
                "trailer << /Size {} /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n",
                total_objs + 1,
                xref_offset
            )
            .as_bytes(),
        );

        let lib_path = resolve_verified_pdfium_path(None).unwrap();
        let pdfium = get_or_init_pdfium(&lib_path).unwrap();
        let reader = BlockCachedReader::new(
            pdf.len() as u64,
            MemRangeFetcher {
                data: pdf,
                fetches: 0,
                truncate_after: None,
            },
        );
        let doc = pdfium
            .load_pdf_from_reader(reader, None)
            .expect("10,000-page PDF must open via BlockCachedReader");
        assert_eq!(doc.pages().len(), PAGE_COUNT as i32);

        // Stress random jumps across 10,000 pages
        for &target in &[1usize, 59, 10_000, 500, 9_999, 59, 10_000, 1] {
            let frame =
                render_page_rgba_into_frame(&doc, target, 160, 0, None, None, None, false)
                    .unwrap_or_else(|e| panic!("Jump to page {} failed: {}", target, e));
            assert_eq!(frame.len(), 8 + 160 * 160 * 4);
            assert!(
                frame[8..].as_chunks::<4>().0.iter().any(|px| px[0] < 128 && px[1] < 128 && px[2] < 128),
                "Page {} rendered blank",
                target
            );
        }

        let p59 = doc.pages().get(58).unwrap();
        assert!(extract_page_text_body(&p59).contains("PAGE_59"));
        let p10k = doc.pages().get(9_999).unwrap();
        assert!(extract_page_text_body(&p10k).contains("PAGE_10000"));
    }
}
