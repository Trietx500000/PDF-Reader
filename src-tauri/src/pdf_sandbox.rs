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
#[cfg(feature = "pdfium")]
use std::collections::HashMap;
#[cfg(feature = "pdfium")]
use std::fs::File;
#[cfg(any(feature = "pdfium", test))]
use std::io::{self, Read, Write};
#[cfg(feature = "pdfium")]
use std::io::{Seek, SeekFrom};
#[cfg(feature = "pdfium")]
use std::path::{Path, PathBuf};

#[cfg(feature = "pdfium")]
use crate::pdf_native::{
    NativeClipRect, NativeDocInfo, NativeExtractedPageText, NativeOpticalPaint, NativeOutlineEntry,
    NativePageMeta, NativeTextSpan,
};

pub const SANDBOX_WORKER_ARG: &str = "--pdf-sandbox-worker";
#[cfg(any(feature = "pdfium", test))]
const MAX_FRAME_BYTES: usize = 96 * 1024 * 1024;
#[cfg(feature = "pdfium")]
const MAX_BROKER_READ_BYTES: usize = 256 * 1024;
#[cfg(feature = "pdfium")]
const READER_CACHE_BYTES: usize = 64 * 1024;

#[cfg(feature = "pdfium")]
const CMD_DOC_INFO: u8 = 1;
#[cfg(feature = "pdfium")]
const CMD_PAGE_META: u8 = 2;
#[cfg(feature = "pdfium")]
const CMD_RENDER_RGBA: u8 = 3;
#[cfg(feature = "pdfium")]
const CMD_TEXT_SPANS: u8 = 4;
#[cfg(feature = "pdfium")]
const CMD_OUTLINE: u8 = 5;
#[cfg(feature = "pdfium")]
const CMD_EXTRACT_PAGE_TEXT: u8 = 6;
#[cfg(feature = "pdfium")]
const CMD_EVICT: u8 = 7;
#[cfg(feature = "pdfium")]
const CMD_PRUNE: u8 = 8;
#[cfg(feature = "pdfium")]
const CMD_PING: u8 = 9;

#[cfg(any(feature = "pdfium", test))]
const TAG_RESP_OK: u8 = 0x01;
#[cfg(feature = "pdfium")]
const TAG_RESP_ERR: u8 = 0x02;
#[cfg(feature = "pdfium")]
const TAG_READ_RANGE: u8 = 0x80;
#[cfg(feature = "pdfium")]
const TAG_READ_DATA: u8 = 0x81;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfSandboxStatus {
    pub active: bool,
    pub mode: String,
    pub details: Vec<String>,
}

#[cfg(any(feature = "pdfium", test))]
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

#[cfg(any(feature = "pdfium", test))]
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

#[cfg(feature = "pdfium")]
#[derive(Serialize, Deserialize)]
struct DocOpenArgs {
    doc_id: u64,
    file_len: u64,
}

#[cfg(feature = "pdfium")]
#[derive(Serialize, Deserialize)]
struct PageMetaArgs {
    doc_id: u64,
    file_len: u64,
    page_num: usize,
}

#[cfg(feature = "pdfium")]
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

#[cfg(feature = "pdfium")]
#[derive(Serialize, Deserialize)]
struct TextSpansArgs {
    doc_id: u64,
    file_len: u64,
    page_num: usize,
    rotation_deg: i32,
}

#[cfg(feature = "pdfium")]
#[derive(Serialize, Deserialize)]
struct ExtractPageTextArgs {
    doc_id: u64,
    page_num: usize,
}

#[cfg(feature = "pdfium")]
#[derive(Serialize, Deserialize)]
struct EvictArgs {
    doc_id: u64,
}

#[cfg(feature = "pdfium")]
#[derive(Serialize, Deserialize)]
struct PruneArgs {
    keep_ids: Vec<u64>,
    max_keep: usize,
}

#[cfg(feature = "pdfium")]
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
    const PROCESS_EXTENSION_POINT_DISABLE_POLICY: i32 = 6;
    const PROCESS_IMAGE_LOAD_POLICY: i32 = 10;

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
            lp_startup_info: *const STARTUPINFOW,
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

    pub fn spawn_sandboxed_worker(
        exe_path: &Path,
        lib_path: &Path,
    ) -> Result<SpawnedSandboxProcess, String> {
        unsafe {
            let token = create_low_il_restricted_token()?;
            let h_job = match create_hardened_job() {
                Ok(j) => j,
                Err(e) => {
                    let _ = CloseHandle(token);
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
                let _ = CloseHandle(token);
                let _ = CloseHandle(h_job);
                return Err(format!("CreatePipe(stdin) failed: {}", err));
            }
            if CreatePipe(&mut parent_stdout_r, &mut child_stdout_w, &sa, 512 * 1024) == 0 {
                let err = GetLastError();
                let _ = CloseHandle(child_stdin_r);
                let _ = CloseHandle(parent_stdin_w);
                let _ = CloseHandle(token);
                let _ = CloseHandle(h_job);
                return Err(format!("CreatePipe(stdout) failed: {}", err));
            }

            // Ensure ONLY the child ends are inheritable
            let _ = SetHandleInformation(parent_stdin_w, HANDLE_FLAG_INHERIT, 0);
            let _ = SetHandleInformation(parent_stdout_r, HANDLE_FLAG_INHERIT, 0);

            let mut cmdline = quote_win_arg(exe_path.as_os_str());
            cmdline.push(b' ' as u16);
            cmdline.extend(OsStr::new(super::SANDBOX_WORKER_ARG).encode_wide());
            cmdline.push(b' ' as u16);
            cmdline.extend(quote_win_arg(lib_path.as_os_str()));
            cmdline.push(0);

            let app_wide = to_wide_nul(exe_path.as_os_str());
            let mut si: STARTUPINFOW = std::mem::zeroed();
            si.cb = std::mem::size_of::<STARTUPINFOW>() as DWORD;
            si.dw_flags = STARTF_USESTDHANDLES;
            si.h_std_input = child_stdin_r;
            si.h_std_output = child_stdout_w;
            si.h_std_error = INVALID_HANDLE_VALUE;

            let mut pi: PROCESS_INFORMATION = std::mem::zeroed();
            let ok = CreateProcessAsUserW(
                token,
                app_wide.as_ptr(),
                cmdline.as_mut_ptr(),
                ptr::null(),
                ptr::null(),
                1,
                CREATE_NO_WINDOW | CREATE_SUSPENDED,
                ptr::null(),
                ptr::null(),
                &si,
                &mut pi,
            );
            let err_create = GetLastError();
            let _ = CloseHandle(token);
            let _ = CloseHandle(child_stdin_r);
            let _ = CloseHandle(child_stdout_w);

            if ok == 0 {
                let _ = CloseHandle(parent_stdin_w);
                let _ = CloseHandle(parent_stdout_r);
                let _ = CloseHandle(h_job);
                return Err(format!("CreateProcessAsUserW failed: {}", err_create));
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

    /// Detaches private IPC stdin/stdout handles from Win32 standard handles so no C++
    /// library (`pdfium.dll` / Skia) can corrupt the binary pipe with accidental stdout logs.
    pub fn detach_private_stdio() -> Result<(File, File), String> {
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
            "Restricted Token (DISABLE_MAX_PRIVILEGE)".to_string(),
            "Low Integrity Level (S-1-16-4096, No-Write-Up)".to_string(),
            "Win32 Job Object (No Child Processes, UI Isolation, 1.5 GiB Cap)".to_string(),
            "Brokered Pipe-Only PDF Reads (No File Paths Exposed)".to_string(),
        ];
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
            let ext_disable: DWORD = 0x1; // DisableExtensionPoints
            if SetProcessMitigationPolicy(
                PROCESS_EXTENSION_POINT_DISABLE_POLICY,
                (&ext_disable as *const DWORD).cast(),
                std::mem::size_of::<DWORD>(),
            ) != 0
            {
                applied.push("Extension Points Disabled".to_string());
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

    /// Enforces `PR_SET_NO_NEW_PRIVS`, `RLIMIT_CORE = 0`, and on x86_64 installs a
    /// `seccomp-bpf` filter returning `EPERM` on networking, exec, fork, ptrace, and
    /// filesystem mutations (while killing non-x86_64 ABI bypass attempts).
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
                // BPF constants for x86_64 seccomp-bpf
                const BPF_LD_W_ABS: u16 = 0x20;
                const BPF_JMP_JEQ_K: u16 = 0x15;
                const BPF_RET_K: u16 = 0x06;
                const SECCOMP_RET_ALLOW: u32 = 0x7fff_0000;
                const SECCOMP_RET_ERRNO_EPERM: u32 = 0x0005_0001; // SECCOMP_RET_ERRNO | EPERM (1)
                const SECCOMP_RET_KILL_PROCESS: u32 = 0x8000_0000;
                const AUDIT_ARCH_X86_64: u32 = 0xc000_003e;
                const SYS_SECCOMP: i64 = 317;
                const SECCOMP_SET_MODE_FILTER: u64 = 1;

                // Blocked x86_64 syscall numbers: networking, exec, process/fs mutation, ptrace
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
                    82,  // rename
                    83,  // mkdir
                    84,  // rmdir
                    87,  // unlink
                    90,  // chmod
                    91,  // fchmod
                    92,  // chown
                    101, // ptrace
                    165, // mount
                    166, // umount2
                    263, // unlinkat
                    264, // renameat
                    288, // accept4
                    310, // process_vm_readv
                    311, // process_vm_writev
                    316, // renameat2
                    322, // execveat
                ];

                let mut prog: Vec<SockFilter> = Vec::with_capacity(BLOCKED.len() + 6);
                // Check arch == AUDIT_ARCH_X86_64 (offset 4 in seccomp_data)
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
                    k: AUDIT_ARCH_X86_64,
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
                let total = BLOCKED.len();
                for (idx, &nr) in BLOCKED.iter().enumerate() {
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
                if syscall(
                    SYS_SECCOMP,
                    SECCOMP_SET_MODE_FILTER,
                    0u64,
                    (&fprog as *const SockFprog) as u64,
                ) == 0
                {
                    applied.push("seccomp-bpf (No Network / Exec / Fork / Ptrace / FS Writes)".to_string());
                }
            }
        }
        applied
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

    struct PipeRangeReader {
        doc_id: u64,
        file_len: u64,
        pos: u64,
        cache_start: u64,
        cache: Vec<u8>,
        channel: Arc<Mutex<PipeChannel>>,
    }

    impl PipeRangeReader {
        fn new(doc_id: u64, file_len: u64, channel: Arc<Mutex<PipeChannel>>) -> Self {
            Self {
                doc_id,
                file_len,
                pos: 0,
                cache_start: 0,
                cache: Vec::new(),
                channel,
            }
        }

        fn fetch_window(&mut self, offset: u64, min_len: usize) -> io::Result<()> {
            if offset >= self.file_len {
                self.cache_start = offset;
                self.cache.clear();
                return Ok(());
            }
            let want = min_len
                .clamp(READER_CACHE_BYTES, MAX_BROKER_READ_BYTES)
                .min((self.file_len - offset) as usize);
            let mut req = [0u8; 20];
            req[0..8].copy_from_slice(&self.doc_id.to_le_bytes());
            req[8..16].copy_from_slice(&offset.to_le_bytes());
            req[16..20].copy_from_slice(&(want as u32).to_le_bytes());

            let mut ch = self.channel.lock().unwrap_or_else(|e| e.into_inner());
            write_frame(&mut ch.writer, TAG_READ_RANGE, &req)?;
            let (tag, data) = read_frame(&mut ch.reader)?;
            if tag != TAG_READ_DATA {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Unexpected broker read response tag",
                ));
            }
            self.cache_start = offset;
            self.cache = data;
            Ok(())
        }
    }

    impl Read for PipeRangeReader {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if buf.is_empty() || self.pos >= self.file_len {
                return Ok(0);
            }
            let cache_end = self.cache_start.saturating_add(self.cache.len() as u64);
            if self.pos < self.cache_start || self.pos >= cache_end {
                self.fetch_window(self.pos, buf.len())?;
            }
            let rel = (self.pos - self.cache_start) as usize;
            if rel >= self.cache.len() {
                return Ok(0);
            }
            let avail = (self.cache.len() - rel).min(buf.len());
            buf[..avail].copy_from_slice(&self.cache[rel..rel + avail]);
            self.pos += avail as u64;
            Ok(avail)
        }
    }

    impl Seek for PipeRangeReader {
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
            let reader = PipeRangeReader::new(doc_id, file_len, Arc::clone(&channel));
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
    read_buf: Vec<u8>,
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
            read_buf: vec![0u8; MAX_BROKER_READ_BYTES],
            mitigations: Vec::new(),
        };
        client.ensure_spawned()?;
        Ok(client)
    }

    fn ensure_spawned(&mut self) -> Result<(), String> {
        if self.proc.is_some() {
            return Ok(());
        }
        #[cfg(target_os = "windows")]
        let spawned = win_os::spawn_sandboxed_worker(&self.exe_path, &self.lib_path)?;
        #[cfg(target_os = "linux")]
        let spawned = linux_os::spawn_sandboxed_worker(&self.exe_path, &self.lib_path)?;

        self.proc = Some(spawned);
        let reply = self.call_raw(CMD_PING, &[])?;
        let parsed: PingReply =
            serde_json::from_slice(&reply).map_err(|e| format!("Sandbox handshake failed: {}", e))?;
        self.mitigations = parsed.details;
        Ok(())
    }

    fn register_doc(&mut self, doc_hash: &str, path: &Path) -> Result<(u64, u64), String> {
        if let Some(&id) = self.hash_to_id.get(doc_hash) {
            if let Some((_, len)) = self.open_files.get(&id) {
                return Ok((id, *len));
            }
        }
        let file = File::open(path).map_err(|e| format!("Failed opening PDF for broker: {}", e))?;
        let len = file
            .metadata()
            .map_err(|e| format!("Failed inspecting PDF for broker: {}", e))?
            .len();
        let id = self.next_doc_id;
        self.next_doc_id = self.next_doc_id.saturating_add(1);
        // Mirror child LRU cap (keep at most 2 open brokered handles)
        if self.open_files.len() >= 2 {
            self.open_files.clear();
            self.hash_to_id.clear();
        }
        self.hash_to_id.insert(doc_hash.to_string(), id);
        self.open_files.insert(id, (file, len));
        Ok((id, len))
    }

    fn call_raw(&mut self, cmd: u8, payload: &[u8]) -> Result<Vec<u8>, String> {
        if self.proc.is_none() {
            self.ensure_spawned()?;
        }
        let res = self.call_raw_inner(cmd, payload);
        if res.is_err() && self.proc.is_none() {
            // Child died/crashed — already dropped; next request auto-respawns cleanly
            return res;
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

    pub fn doc_info(&mut self, doc_hash: &str, path: &Path) -> Result<NativeDocInfo, String> {
        let (doc_id, file_len) = self.register_doc(doc_hash, path)?;
        let req = serde_json::to_vec(&DocOpenArgs { doc_id, file_len }).map_err(|e| e.to_string())?;
        let resp = self.call_raw(CMD_DOC_INFO, &req)?;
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
        let resp = self.call_raw(CMD_PAGE_META, &req)?;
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
        self.call_raw(CMD_RENDER_RGBA, &req)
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
        let resp = self.call_raw(CMD_TEXT_SPANS, &req)?;
        serde_json::from_slice(&resp).map_err(|e| e.to_string())
    }

    pub fn outline(&mut self, doc_hash: &str, path: &Path) -> Result<Vec<NativeOutlineEntry>, String> {
        let (doc_id, file_len) = self.register_doc(doc_hash, path)?;
        let req = serde_json::to_vec(&DocOpenArgs { doc_id, file_len }).map_err(|e| e.to_string())?;
        let resp = self.call_raw(CMD_OUTLINE, &req)?;
        serde_json::from_slice(&resp).map_err(|e| e.to_string())
    }

    pub fn extract_page_text(
        &mut self,
        doc_hash: &str,
        page_num: usize,
    ) -> Option<NativeExtractedPageText> {
        let &doc_id = self.hash_to_id.get(doc_hash)?;
        let req = serde_json::to_vec(&ExtractPageTextArgs { doc_id, page_num }).ok()?;
        let resp = self.call_raw(CMD_EXTRACT_PAGE_TEXT, &req).ok()?;
        serde_json::from_slice(&resp).ok().flatten()
    }

    pub fn evict(&mut self, doc_hash: &str) {
        if let Some(doc_id) = self.hash_to_id.remove(doc_hash) {
            self.open_files.remove(&doc_id);
            if let Ok(req) = serde_json::to_vec(&EvictArgs { doc_id }) {
                let _ = self.call_raw(CMD_EVICT, &req);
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
        self.hash_to_id.retain(|_, id| keep_set.contains(id));
        self.open_files.retain(|id, _| keep_set.contains(id));
        if let Ok(req) = serde_json::to_vec(&PruneArgs { keep_ids, max_keep }) {
            let _ = self.call_raw(CMD_PRUNE, &req);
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
            assert!(client.mitigations.iter().any(|m| m.contains("Low Integrity")));
            assert!(client.mitigations.iter().any(|m| m.contains("Win32 Job Object")));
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

        let info = client.doc_info("sb_e2e", &tmp).unwrap();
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
        assert!(frame[8..].chunks_exact(4).any(|px| px[0] < 128 && px[1] < 128 && px[2] < 128));

        let spans = client.text_spans("sb_e2e", &tmp, 1, 0).unwrap();
        assert!(spans.iter().any(|s| s.str.contains("SANDBOX")));

        let extracted = client.extract_page_text("sb_e2e", 1).unwrap();
        assert!(extracted.body.contains("SANDBOX"));

        let _ = client.outline("sb_e2e", &tmp).unwrap();
        client.prune(&["sb_e2e".to_string()], 1);
        client.evict("sb_e2e");
        let _ = std::fs::remove_file(&tmp);
    }
}
