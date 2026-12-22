//! MelloGram app entry point, shared by desktop (`main.rs`) and mobile
//! (Android/iOS load this library and call the mobile entry point).
// No hand-written unsafe code; Tauri macro expansions are exempt.
#![deny(unsafe_code)]

mod actions;
mod activity;
mod bots;
mod background;
mod secrets;
mod secret_chats;
mod traffic;
mod uploads;
mod commands;
mod e2e;
mod media;
mod media_vault;
mod media_parity;
mod unlock;
mod net;
mod network;
mod parity;
mod account_security;
mod money;
mod extras;
mod features;
mod admin;
mod calls;
mod channels;
mod stories;
mod accounts;
mod mellorpc;
mod state;
mod wallpapers;
mod richtext;
mod communities;
mod proxy;
mod restore;
mod dictation;

use std::sync::Arc;

use tauri::Manager;

/// Builds the desktop main window from its config entry (`"create": false`)
/// so it can carry a permission handler: the microphone is allowed for voice
/// notes and the camera for round video messages (WebKitGTK otherwise refuses it silently, and WebView2/WKWebView
/// would ask on every recording); everything else keeps the platform default.
/// Android creates its window from `tauri.android.conf.json` and asks for the
/// runtime permission itself.
fn create_main_window(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(desktop)]
    {
        use tauri::webview::{PermissionKind, PermissionResponse};
        let config = app.config().app.windows.iter().find(|w| w.label == "main").cloned().ok_or("the main window is missing from tauri.conf.json")?;
        tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?
            .on_permission_request(|_, kind| match kind {
                // Microphone: voice notes and calls. Camera and screen capture:
                // video calls and screen sharing, only ever started by the user.
                PermissionKind::Microphone | PermissionKind::Camera | PermissionKind::DisplayCapture => PermissionResponse::Allow,
                _ => PermissionResponse::Default,
            })
            .build()?;
    }
    #[cfg(not(desktop))]
    let _ = app;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "mellogram=info,warn".into()),
        )
        .try_init();

    let builder = tauri::Builder::default().plugin(tauri_plugin_notification::init());
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_autostart::init(
        tauri_plugin_autostart::MacosLauncher::LaunchAgent,
        Some(vec!["--minimized"]),
    ));
    builder
        .register_asynchronous_uri_scheme_protocol(media_vault::SCHEME, |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            tauri::async_runtime::spawn_blocking(move || responder.respond(media_vault::respond(&app, &request)));
        })
        .register_asynchronous_uri_scheme_protocol(bots::BRIDGE_SCHEME, |ctx, request, responder| {
            responder.respond(bots::bridge_respond(ctx.app_handle(), &request));
        })
        .setup(|app| {
            create_main_window(app)?;
            let dir = app.path().app_config_dir()?;
            #[cfg(desktop)]
            restore::attach(app.handle(), dir.clone());
            let state = Arc::new(state::AppState::open(app.handle().clone(), dir)?);
            app.manage(Arc::clone(&state));
            app.manage(secret_chats::SecretChats::new(app.handle().clone())?);
            uploads::clean_stale(app.handle());
            media_vault::purge_plaintext(app.handle());
            // Clear any presence left by an interrupted previous session.
            state.publish_presence();
            let rpc = state.store.lock().unwrap().settings.rpc.clone();
            mellorpc::start(Arc::clone(&state), rpc.native_enabled, rpc.discord_compat_enabled);
            background::setup(app.handle(), &state)?;
            // Reconnect in the background if credentials are already saved.
            let connection_state = Arc::clone(&state);
            tauri::async_runtime::spawn(async move {
                if let Err(e) = connection_state.ensure_connected(crate::state::CONNECT_TIMEOUT).await {
                    tracing::warn!("auto-connect failed: {e}");
                }
            });
            Ok(())
        })
        .invoke_handler(bots::main_window_only(tauri::generate_handler![
            richtext::send_rich_message,
            richtext::edit_rich_message,
            richtext::save_rich_file,
            richtext::press_rich_button,
            richtext::to_markup,
            communities::list_communities,
            communities::community_info,
            communities::mute_community,
            communities::create_community,
            communities::community_link,
            communities::collapse_community,
            communities::pin_community,
            communities::join_community,
            communities::leave_community,
            communities::edit_community,
            communities::community_link_requests,
            communities::answer_link_request,
            communities::community_ban,
            communities::community_member_chats,
            wallpapers::get_wallpapers,
            wallpapers::set_wallpapers,
            wallpapers::wallpaper_presets,
            wallpapers::wallpaper_preview_css,
            wallpapers::list_wallpaper_images,
            wallpapers::import_wallpaper_image,
            wallpapers::delete_wallpaper_image,
            commands::app_info,
            secret_chats::secret_status,
            secret_chats::secret_set_enabled,
            secret_chats::secret_wipe,
            secret_chats::secret_start,
            secret_chats::secret_accept,
            secret_chats::secret_close,
            secret_chats::secret_history,
            secret_chats::secret_send_text,
            secret_chats::secret_send_file,
            secret_chats::secret_send_sticker,
            secret_chats::secret_open_media,
            secret_chats::secret_set_ttl,
            secret_chats::secret_delete,
            secret_chats::secret_clear,
            secret_chats::secret_typing,
            secret_chats::secret_mark_read,
            secret_chats::secret_key,
            secret_chats::secret_rekey,
            e2e::e2e_status,
            e2e::e2e_identity,
            e2e::e2e_reset_identity,
            e2e::e2e_import_peer,
            e2e::e2e_forget_peer,
            e2e::e2e_chat_state,
            e2e::e2e_set_chat,
            e2e::e2e_verify_peer,
            e2e::e2e_clear_history,
            e2e::e2e_group_state,
            e2e::e2e_group_enable,
            e2e::e2e_group_disable,
            e2e::e2e_group_rotate,
            e2e::e2e_group_share,
            e2e::e2e_group_request_keys,
            e2e::e2e_group_sweep,
            commands::membership_log,
            commands::chat_info,
            commands::chat_members,
            media::media_file,
            media::media_text,
            media::media_lottie,
            media::chat_photo,
            media::media_selftest,
            media::media_errors,
            media::media_report,
            activity::traffic_log,
            activity::traffic_clear,
            activity::wakatime_status,
            activity::wakatime_set_key,
            activity::wakatime_heartbeat,
            activity::melloid_badges,
            activity::zone_for_chat,
            activity::service_health,
            commands::check_for_update,
            network::get_network_settings,
            network::set_network_settings,
            calls::call_capabilities,
            calls::call_config,
            calls::call_request,
            calls::call_accept,
            calls::call_discard,
            calls::call_signal,
            calls::call_rate,
            calls::call_save_debug,
            calls::call_active,
            calls::call_history,
            calls::call_history_delete,
            calls::group_call_for_chat,
            calls::group_call_create,
            calls::group_call_get,
            calls::group_call_join,
            calls::group_call_leave,
            calls::group_call_end,
            calls::group_call_participants,
            calls::group_call_edit_participant,
            calls::group_call_record,
            calls::group_call_set_title,
            calls::group_call_settings,
            calls::group_call_invite_link,
            calls::group_call_invite,
            calls::group_call_start_scheduled,
            calls::group_call_subscribe,
            calls::group_call_present,
            calls::group_call_stop_presenting,
            calls::group_call_check,
            calls::group_call_rtmp,
            calls::group_call_join_as,
            calls::call_sdp_munge,
            calls::call_sdp_local,
            calls::call_sdp_answer,
            calls::call_video_constraints,
            account_security::password_strength,
            account_security::two_step_status,
            account_security::check_two_step_password,
            account_security::set_two_step_password,
            account_security::set_two_step_hint,
            account_security::remove_two_step_password,
            account_security::set_recovery_email,
            account_security::confirm_recovery_email,
            account_security::resend_recovery_email,
            account_security::cancel_recovery_email,
            account_security::request_password_recovery,
            account_security::check_recovery_code,
            account_security::recover_two_step_password,
            account_security::reset_two_step_password,
            account_security::decline_password_reset,
            account_security::login_request_recovery,
            account_security::login_recover,
            account_security::login_reset_password,
            account_security::send_change_phone_code,
            account_security::change_phone,
            account_security::send_login_email_code,
            account_security::verify_login_email,
            account_security::list_passkeys,
            account_security::delete_passkey,
            money::stars_overview,
            money::stars_transactions,
            money::stars_subscriptions,
            money::set_stars_subscription,
            money::renew_stars_subscription,
            money::stars_topup_options,
            money::send_paid_reaction,
            money::invoice_form,
            money::pay_stars_invoice,
            money::validate_payment_info,
            money::pay_with_provider,
            money::payment_receipt,
            money::saved_payment_info,
            money::clear_saved_payment_info,
            money::revenue_stats,
            money::revenue_withdrawal_url,
            money::revenue_ads_url,
            money::star_gifts,
            money::can_send_gift,
            money::saved_gifts,
            money::set_gift_shown,
            money::convert_gift,
            money::unique_gift,
            money::premium_promo,
            money::premium_gift_options,
            money::check_gift_code,
            money::apply_gift_code,
            money::wallet_state,
            money::wallet_transactions,
            parity::react_message,
            parity::forward_messages,
            parity::pin_message,
            parity::search_chat,
            parity::mute_chat,
            parity::archive_chat,
            parity::pin_chat,
            parity::preview_format,
            parity::list_sessions,
            parity::terminate_session,
            parity::translate_message,
            uploads::begin_upload,
            uploads::upload_chunk,
            uploads::finish_upload,
            uploads::cancel_upload,
            uploads::discard_staged,
            media_parity::send_rich_media,
            media_parity::open_ttl_media,
            media_parity::purge_message_media,
            media_parity::set_profile_video,
            media_parity::set_chat_video,
            media_parity::chat_photo_video,
            media::save_media,
            media::send_location,
            media::get_media_settings,
            media::set_media_settings,
            media::clear_media_cache,
            commands::get_melloid_profile,
            commands::save_melloid_profile,
            commands::get_settings,
            commands::set_general,
            commands::set_notifications,
            commands::set_rpc_settings,
            commands::set_credentials,
            commands::login_state,
            commands::request_code,
            commands::resend_code,
            commands::qr_login,
            commands::chat_folders,
            commands::cancel_qr,
            commands::cancel_code,
            commands::submit_code,
            commands::submit_password,
            commands::logout,
            commands::list_chats,
            commands::load_history,
            commands::send_message,
            commands::typing,
            commands::mark_read,
            commands::mark_all_read,
            commands::delete_messages,
            commands::edit_message,
            commands::list_plugins,
            commands::set_plugin_enabled,
            commands::set_plugin_setting,
            commands::reset_plugin_settings,
            commands::set_plugin_favorite,
            commands::list_commands,
            commands::ui_plugins,
            commands::list_themes,
            commands::get_theme_source,
            commands::install_theme,
            commands::install_theme_url,
            commands::remove_theme,
            commands::set_enabled_themes,
            commands::set_theme_variable,
            commands::set_quick_css,
            commands::get_stylesheet,
            commands::export_backup,
            commands::import_backup,
            extras::get_appearance,
            extras::set_appearance,
            extras::list_workspaces,
            extras::create_workspace,
            extras::switch_workspace,
            extras::duplicate_workspace,
            extras::update_workspace,
            extras::delete_workspace,
            extras::export_profile,
            extras::inspect_profile,
            extras::import_profile,
            extras::lock_status,
            extras::set_lock_pin,
            extras::pin_strength,
            extras::qr_svg,
            extras::clear_lock_pin,
            unlock::unlock,
            unlock::unlock_status,
            unlock::totp_begin,
            unlock::totp_confirm,
            unlock::totp_disable,
            unlock::recovery_codes_regenerate,
            unlock::set_duress_pin,
            extras::set_lock_options,
            extras::plugin_storage_get,
            extras::plugin_storage_set,
            extras::get_diagnostics,
            extras::run_tests,
            extras::support_bundle,
            extras::startup_status,
            extras::restart_app,
            features::shared_media,
            features::search_global,
            features::list_contacts,
            features::create_chat,
            features::vote_poll,
            features::send_poll,
            features::get_privacy,
            features::set_privacy,
            features::list_blocked,
            features::set_blocked,
            features::picker_stickers,
            features::picker_gifs,
            features::picker_file,
            features::send_picker_item,
            features::invite_link,
            features::forum_topics,
            features::topic_history,
            features::send_to_topic,
            features::get_message,
            features::message_link,
            admin::chat_admin,
            admin::manage_members,
            admin::kick_member,
            admin::restrict_member,
            admin::unrestrict_member,
            admin::set_admin,
            admin::set_default_permissions,
            admin::set_slow_mode,
            admin::admin_log,
            actions::list_scheduled,
            actions::send_scheduled_now,
            actions::delete_scheduled,
            actions::save_folder,
            actions::delete_folder,
            actions::order_folders,
            actions::own_profile,
            actions::edit_profile,
            actions::set_username,
            actions::delete_profile_photo,
            actions::set_account_ttl,
            actions::terminate_other_sessions,
            actions::list_web_logins,
            actions::check_invite,
            actions::join_invite,
            actions::join_chat,
            actions::leave_chat,
            actions::clear_history,
            actions::delete_channel,
            actions::mark_unread,
            actions::unread_mentions,
            actions::read_mentions,
            actions::unpin_all,
            actions::add_contact,
            actions::delete_contact,
            actions::add_contact_by_phone,
            actions::set_chat_title,
            actions::set_chat_about,
            actions::set_chat_username,
            actions::set_chat_switch,
            actions::set_auto_delete,
            actions::add_members,
            actions::list_invites,
            actions::create_invite,
            actions::revoke_invite,
            actions::join_requests,
            actions::answer_join_request,
            actions::create_topic,
            actions::edit_topic,
            actions::pin_topic,
            actions::delete_topic,
            actions::message_receipts,
            actions::press_button,
            actions::start_bot,
            actions::bot_commands,
            actions::inline_query,
            actions::install_sticker_set,
            actions::list_sponsored,
            actions::sponsored_event,
            actions::list_stories,
            actions::read_stories,
            actions::react_story,
            actions::delete_story,
            actions::save_draft,
            actions::edit_scheduled,
            actions::history_around,
            actions::comments_thread,
            actions::end_web_login,
            actions::send_inline_result,
            actions::sticker_set_of,
            actions::open_link,
            actions::set_profile_photo,
            actions::set_chat_photo,
            actions::post_story,
            actions::story_file,
            stories::send_story,
            stories::edit_story,
            stories::delete_stories,
            stories::story_archive,
            stories::pinned_stories,
            stories::set_stories_pinned,
            stories::pin_stories_to_top,
            stories::story_albums,
            stories::album_stories,
            stories::create_story_album,
            stories::update_story_album,
            stories::delete_story_album,
            stories::story_viewers,
            stories::reply_story,
            stories::peer_stories,
            stories::story_targets,
            stories::story_link,
            stories::stealth_status,
            stories::activate_stealth,
            channels::chat_stats,
            channels::load_stats_graph,
            channels::message_stats,
            channels::story_stats,
            channels::boost_status,
            channels::my_boosts,
            channels::apply_boost,
            channels::list_boosters,
            channels::boost_link_chat,
            channels::giveaway_info,
            channels::welcome_messages,
            channels::add_welcome_message,
            channels::edit_welcome_message,
            channels::delete_welcome_message,
            channels::channel_recommendations,
            channels::news_feed,
            accounts::list_accounts,
            accounts::add_account,
            accounts::switch_account,
            accounts::remove_account,
            bots::open_mini_app,
            bots::mini_app_deliver,
            bots::mini_app_close,
            bots::mini_app_fullscreen,
            bots::mini_app_focus,
            bots::mini_app_confirm_close,
            bots::mini_app_prolong,
            bots::mini_app_send_data,
            bots::mini_app_custom_method,
            bots::mini_app_can_write,
            bots::mini_app_allow_write,
            bots::mini_app_share_phone,
            bots::bot_apps,
            bots::attach_menu_bots,
            bots::toggle_attach_menu,
            bots::bot_app_info,
            bots::resolve_app_link,
            bots::game_high_scores,
            bots::request_url_auth,
            bots::accept_url_auth,
            bots::decline_url_auth,
            bots::press_ephemeral_button,
            bots::bot_welcome_messages,
            proxy::proxy_settings,
            proxy::proxy_parse_link,
            proxy::proxy_save,
            proxy::proxy_remove,
            proxy::proxy_select,
            proxy::proxy_set_options,
            proxy::proxy_check,
            proxy::proxy_share_link,
            proxy::proxy_reconnect,
            proxy::proxy_for_calls,
            proxy::proxy_promo,
            proxy::proxy_hide_promo,
            proxy::connection_status,
            proxy::get_data_prefs,
            proxy::set_data_prefs,
            proxy::auto_download_limit,
            restore::restore_get,
            restore::restore_save,
            restore::restore_set_enabled,
            restore::open_chat_window,
            dictation::dictation_transcribe,
        ]))
        .on_window_event(|window, event| {
            // Mini app, chat and payment windows handle their own events (see
            // `bots`, `restore`): closing one must neither go to the tray nor
            // shut MelloGram down.
            if window.label() != "main" {
                return;
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if background::intercept_close(window) {
                    api.prevent_close();
                }
            }
            if let tauri::WindowEvent::Focused(focused) = event {
                background::set_mobile_focus(*focused);
                if *focused {
                    background::window_focused_again(window.app_handle());
                }
            }
            if let tauri::WindowEvent::Destroyed = event {
                #[cfg(desktop)]
                restore::close_chat_windows(window.app_handle());
                if let Some(state) = window.app_handle().try_state::<Arc<state::AppState>>() {
                    state.shutdown();
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running MelloGram");
}
