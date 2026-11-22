pub mod contract;
pub mod discovery;
pub mod exec;
pub mod forward;
pub mod ipc;
pub mod logs;
pub mod metrics;
pub mod mutate;
pub mod objects;
pub mod rbac;
pub mod redact;
pub mod session;
pub mod state;
pub mod store;
pub mod table;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // kube-rs only hides the console window of exec credential plugins (aws, gke-gcloud-auth-plugin,
    // kubelogin ...) when asked to. Without it every token refresh flashes a console on Windows.
    // SAFETY: nothing else runs yet; no other thread can be reading the environment.
    #[cfg(windows)]
    unsafe {
        std::env::set_var("KUBE_RS_UNSTABLE_CREATE_NO_WINDOW", "1");
    }

    let state = state::AppState::default();
    let streams = state.clone();
    let result = tauri::Builder::default()
        .manage(state)
        // A reload (F5, HMR, navigation) orphans the old page's channels without failing their sends.
        // The window starts hidden (tauri.conf.json) and is shown once the page has loaded, so the
        // first thing on screen is the themed UI, not an empty white webview.
        .on_page_load(move |webview, payload| match payload.event() {
            tauri::webview::PageLoadEvent::Started => {
                streams.stop_all_streams();
            }
            tauri::webview::PageLoadEvent::Finished => {
                let _ = webview.window().show();
                let _ = webview.window().set_focus();
            }
        })
        .setup(|app| {
            // never stay invisible if the page fails to load
            use tauri::Manager;
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(3));
                if let Some(w) = handle.get_webview_window("main") {
                    if !w.is_visible().unwrap_or(true) {
                        let _ = w.show();
                    }
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            session::cmd::list_contexts,
            session::cmd::connect,
            discovery::cmd::discover,
            table::cmd::subscribe_table,
            state::cmd::stop_stream,
            objects::cmd::get_yaml,
            objects::cmd::get_json,
            objects::cmd::list_events,
            objects::cmd::pods_for,
            objects::cmd::decode_secret,
            mutate::cmd::apply_yaml,
            mutate::cmd::delete_object,
            mutate::cmd::patch_object,
            mutate::cmd::scale,
            mutate::cmd::restart,
            mutate::cmd::trigger_cron_job,
            metrics::cmd::pod_metrics,
            metrics::cmd::node_metrics,
            logs::cmd::stream_logs,
            exec::cmd::exec_start,
            exec::cmd::exec_write,
            exec::cmd::exec_resize,
            forward::cmd::start_forward,
            forward::cmd::list_forwards,
            forward::cmd::stop_forward,
            rbac::cmd::can_i,
            store::cmd::load_state,
            store::cmd::save_state,
        ])
        .run(tauri::generate_context!());
    if let Err(e) = result {
        eprintln!("kns failed to start: {e}");
        std::process::exit(1);
    }
}
