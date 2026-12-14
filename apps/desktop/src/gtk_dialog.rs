use gtk4::{FileDialog, Window, glib, prelude::*};

pub async fn run_file_dialog<T, F>(title: String, open: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(FileDialog, Option<&Window>, async_channel::Sender<Result<T, String>>) + Send + 'static,
{
    let (sender, receiver) = async_channel::bounded(1);
    glib::idle_add_once(move || {
        let windows: Vec<_> = Window::list_toplevels()
            .into_iter()
            .filter_map(|widget| widget.downcast::<Window>().ok())
            .filter(|window| window.is_visible() && !window.has_css_class("deepbot-pet-window"))
            .collect();
        let parent = windows
            .iter()
            .find(|window| window.has_css_class("nsh-main-window"))
            .or_else(|| windows.iter().find(|window| window.is_active()))
            .or_else(|| windows.first());
        let dialog = FileDialog::builder().title(&title).modal(true).build();
        open(dialog, parent, sender);
    });
    receiver.recv().await.map_err(|error| error.to_string())?
}
