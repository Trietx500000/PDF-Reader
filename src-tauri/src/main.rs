// Prevents additional console window on Windows in release
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if folio_lib::maybe_run_pdf_sandbox_worker() {
        return;
    }
    folio_lib::run();
}
