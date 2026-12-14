//! Platform stub for non-Linux targets (macOS / Windows floating pet backends land in phase 2).
//! Reports `unsupported_platform` cleanly so notifications always stay on native OS channels.

use super::{PetCapability, PetOpResult, PetPlatformBackend, PetPosition, PetRenderState};

pub struct StubPetBackend;

impl PetPlatformBackend for StubPetBackend {
    fn probe() -> PetCapability {
        PetCapability::unavailable(
            "unsupported_platform",
            "当前平台暂未启用桌面宠物窗口，已自动降级为系统通知",
        )
    }

    fn show(&mut self, _state: &PetRenderState, _pos: Option<&PetPosition>) -> PetOpResult {
        PetOpResult {
            ok: false,
            reason: Some("unsupported_platform".into()),
            detail: Some("当前平台暂未启用桌面宠物窗口".into()),
        }
    }

    fn hide(&mut self) -> PetOpResult {
        PetOpResult::success()
    }

    fn update(&mut self, _state: &PetRenderState) -> PetOpResult {
        PetOpResult {
            ok: false,
            reason: Some("unsupported_platform".into()),
            detail: None,
        }
    }

    fn reset_position(&mut self) -> Result<PetPosition, String> {
        Err("unsupported_platform".into())
    }

    fn set_hide_on_close(&mut self, _enabled: bool) -> Result<(), String> {
        Ok(())
    }

    fn set_fullscreen_watch(&mut self, _enabled: bool) -> Result<(), String> {
        Ok(())
    }

    fn focus_main_window(&mut self) -> Result<(), String> {
        Ok(())
    }

    fn hide_main_window(&mut self) -> Result<(), String> {
        Ok(())
    }

    fn quit_app(&mut self) -> Result<(), String> {
        Ok(())
    }
}
