import sys
editor, root = sys.argv[1], sys.argv[2]
def edit(path, *pairs):
    p = f"{root}/{path}"
    s = open(p, encoding="utf-8", newline="").read()
    for a, b in pairs:
        if s.count(a) != 1:
            sys.exit(f"{path}: {s.count(a)} times: {a[:90]!r}")
        s = s.replace(a, b)
    open(p, "w", encoding="utf-8", newline="").write(s)

if editor == "photocraft":
    edit("crates/ui-egui/src/control/dispatch.rs", ('''        "app.quit" => {
            app.allow_close = true;''', '''        // MOSS: a copy for keeping unsaved work, under the name the other editors have for it.
        "file.saveCopy" => match (str_param(p, "path"), crate::FormatChoices::from_params(p, "file.saveCopy")) {
            (Some(path), Ok(choices)) if !path.trim().is_empty() => Reply::from_result(app.save_copy_automation(path, choices)),
            (_, Ok(_)) => err("missing `path`"),
            (_, Err(e)) => err(e),
        },
        "app.quit" => {
            app.allow_close = true;'''))
    edit("crates/ui-egui/src/control.rs",
        ('''    "engine.execute",
    "jobs.cancel",''', '''    "engine.execute",
    "file.saveCopy",
    "jobs.cancel",'''),
        ('''//! - `app.quit`
''', '''//! - `file.saveCopy {path}`: write the document as it stands to `path`, with `app.save`'s format fields; the document keeps
//!   its own path, unsaved mark and history. Replies `{path, bytes, warnings}`
//! - `app.quit`
'''))
    edit("crates/ui-egui/src/app/files.rs", ('''}

/// The name a new document starts with.
const UNTITLED''', '''
    /// MOSS: writes the document as it stands to `path` through the control session's writer, whole or not at all. A copy
    /// only: the document's own path, its unsaved mark, its history and the status line stay as they are, and no save
    /// event runs. A box still being dragged and text still being typed are not applied for it.
    pub fn save_copy_automation(&mut self, path: &str, choices: FormatChoices) -> Result<Value, String> {
        let settings = ExportSettings { read_linked_files: false, ..choices.apply(self.save_settings()) };
        let state = self.session.active().ok_or("no document")?;
        if state.path.as_deref().is_some_and(|own| photocraft_engine::file_cmds::same_file(own, path)) {
            return Err(format!("{path} is the document's own file: a copy goes to another path"));
        }
        ensure_memory_to_save(&state.doc, path)?;
        let export = self.services.export.as_ref().ok_or("no exporter configured")?;
        let (bytes, warnings) = export(&state.doc, path, &settings)?;
        let write = self.services.automation_write.as_mut().ok_or("automation write authority is not configured")?;
        write(path, &bytes)?;
        Ok(json!({"path": path, "bytes": bytes.len(), "warnings": warnings}))
    }
}

/// The name a new document starts with.
const UNTITLED'''))
    p = f"{root}/crates/ui-egui/src/save_identity_tests.rs"
    s = open(p, encoding="utf-8", newline="").read()
    s += '''
/// `file.saveCopy` as the page and an agent ask for it.
fn moss_copy(app: &mut PhotocraftApp, params: serde_json::Value) -> Result<serde_json::Value, String> {
    let ctx = app.ctx().clone();
    let (request, _reply) = crate::ControlRequest::new("file.saveCopy", params);
    let crate::control::Reply::Done(answer) = crate::control::handle(app, &ctx, &request) else { panic!("a copy is answered at once") };
    if answer["ok"] == true { Ok(answer["result"].clone()) } else { Err(answer["error"].as_str().unwrap_or_default().to_owned()) }
}

/// Everything a copy must leave alone.
fn moss_standing(app: &PhotocraftApp) -> (String, Option<String>, u64, u64, bool, usize, usize, String) {
    let st = app.session.active().unwrap();
    let (name, path, revision, saved) = identity(app);
    (name, path, revision, saved, st.is_dirty(), st.history.past_len(), app.session.journal.len(), app.ui.status.clone())
}

/// MOSS: the copy holds the unsaved work, layers too; the document stays the file it is, as unsaved as it was, with its undo steps.
#[test]
fn moss_save_copy_writes_the_document_as_it_stands_and_leaves_it_as_it_is() {
    for ending in ["psd", "pcraft"] {
        let mut app = app();
        app.save_as(Some("original.psd".into())).unwrap();
        app.run("layer.new.layer", json!({"name": "Not saved yet"})).unwrap();
        let written = Rc::new(RefCell::new(Vec::<(String, Vec<u8>)>::new()));
        let sink = written.clone();
        app.services.automation_write = Some(Box::new(move |path, bytes| {
            sink.borrow_mut().push((path.to_owned(), bytes.to_vec()));
            Ok(())
        }));
        app.services.write = Some(Box::new(|_, _| panic!("a copy goes through the control session's writer")));
        let before = moss_standing(&app);
        assert!(before.4, "the last layer isn't saved");
        let path = format!("写し/copy.{ending}");
        let answer = moss_copy(&mut app, json!({"path": path})).unwrap();
        assert_eq!(moss_standing(&app), before);
        let written = written.borrow();
        assert_eq!((written.len(), written[0].0.as_str()), (1, path.as_str()));
        assert_eq!((answer["path"].as_str(), answer["bytes"].as_u64()), (Some(path.as_str()), Some(written[0].1.len() as u64)));
        let copy = photocraft_io::import(&format!("copy.{ending}"), &written[0].1).unwrap().document;
        let open = &app.session.active().unwrap().doc;
        assert_eq!((copy.size, copy.layer_count()), (open.size, open.layer_count()));
        let layers = open.layer_count();
        app.run("edit.undo", json!({})).unwrap();
        assert_eq!(app.session.active().unwrap().doc.layer_count(), layers - 1, "the last step can still be undone");
    }
}

/// MOSS: a copy that can't be made or written changes nothing; one without a path, a document or a path of its own is refused.
#[test]
fn moss_save_copy_that_fails_or_has_no_place_leaves_everything_as_it_is() {
    let mut app = app();
    app.save_as(Some("original.psd".into())).unwrap();
    app.run("layer.new.layer", json!({})).unwrap();
    let before = moss_standing(&app);
    for params in [json!({}), json!({"path": " "}), json!({"path": 7}), json!({"path": "original.psd"}), json!({"path": "copy.psd", "maximizeCompatibility": "no"})] {
        assert!(moss_copy(&mut app, params.clone()).is_err(), "{params}");
    }
    app.services.automation_write = Some(Box::new(|_, _| Err("disk full".into())));
    assert_eq!(moss_copy(&mut app, json!({"path": "copy.psd"})).unwrap_err(), "disk full");
    app.services.export = Some(Box::new(|_, _, _| Err("cannot encode".into())));
    assert_eq!(moss_copy(&mut app, json!({"path": "copy.psd"})).unwrap_err(), "cannot encode");
    assert_eq!(moss_standing(&app), before);
    let mut empty = PhotocraftApp::new(Session::new(), Services::default());
    assert_eq!(moss_copy(&mut empty, json!({"path": "copy.psd"})).unwrap_err(), "no document");
}
'''
    open(p, "w", encoding="utf-8", newline="").write(s)
else:
    edit("crates/ui-egui/src/control/requests.rs",
        ('''        "ui.open" => app.open(str_param("path")?),
''', '''        "ui.open" => app.open(str_param("path")?),
        // MOSS: a copy for keeping unsaved work, under the name the other editors have for it.
        "file.saveCopy" => {
            only_params(p, method, &["path"])?;
            app.save_copy(str_param("path")?)
        }
'''),
        ("ui.set, ui.open, ui.screenshot)", "ui.set, ui.open, ui.screenshot, file.saveCopy)"))
    edit("crates/ui-egui/src/editing/save.rs", ('''    /// Deliver through a connected embedding page; `None` leaves''', '''    /// MOSS: writes the document in front as it stands to `path`, whole or not at all: its last saved file with the changes
    /// since, checked to open again. A copy only: the document's own path, its unsaved mark and its undo steps stay as they
    /// are, and its Will Save actions don't run. What is still being typed in an open field is not in it yet.
    pub(crate) fn save_copy(&self, path: &str) -> Result<serde_json::Value, String> {
        let doc = self.active.and_then(|i| self.views.get(i)).and_then(|v| self.session.get(v.id)).ok_or("no document")?;
        if path.trim().is_empty() {
            return Err("file.saveCopy: missing string parameter path".into());
        }
        if doc.path.as_deref().is_some_and(|own| crate::same_file(own, path)) {
            return Err(format!("{path} is the document's own file: a copy goes to another path"));
        }
        let bytes = self.session.save_bytes(doc.id).map_err(|e| e.to_string())?;
        self.session.check_save(doc.id, &bytes).map_err(|e| e.to_string())?;
        match self.host_copy.as_ref() {
            Some(hand) => hand(path, &bytes, true)?,
            None => {
                self.host.files().write(Path::new(path), &bytes, WriteIntent::SaveAs).map_err(|e| e.to_string())?;
            }
        }
        Ok(serde_json::json!({ "path": path, "bytes": bytes.len() }))
    }

    /// Deliver through a connected embedding page; `None` leaves'''))
    edit("crates/ui-egui/src/lib.rs", ('''    pub host_save: Option<HostSaveFn>,
''', '''    pub host_save: Option<HostSaveFn>,
    /// MOSS: hands the page a copy it asked for (`file.saveCopy`), told from a save.
    pub host_copy: Option<HostSaveFn>,
'''))
    edit("crates/ui-egui/src/app.rs", ('''            host_save: None,
''', '''            host_save: None,
            host_copy: None,
'''))
    edit("apps/pdfcraft-web/src/main.rs",
        ('''                        app.host_save = Some(bridge.save_fn());
''', '''                        app.host_save = Some(bridge.save_fn());
                        app.host_copy = Some(bridge.copy_fn());
'''),
        ('''        pub fn dirty_fn(&self)''', '''        /// A copy the page asked for by name: its message carries `id: "asked"`, which no save does.
        pub fn copy_fn(&self) -> pdfcraft_ui_egui::HostSaveFn {
            let host = self.host.clone();
            Box::new(move |name, bytes, save_as| host.post_save(name, bytes, Some("asked"), save_as))
        }

        pub fn dirty_fn(&self)'''))
    p = f"{root}/crates/ui-egui/tests/it/control.rs"
    s = open(p, encoding="utf-8", newline="").read()
    s += '''
/// Everything a copy must leave alone: the document as `ui.state` lists it, its undo steps, and the bytes it was last saved as.
fn moss_standing(h: &mut Harness<'static, PdfCraftApp>, c: &ControlClient) -> (Value, Value, Vec<u8>) {
    let document = ok(h, c, "ui.state", json!({}))["documents"][0].clone();
    let commands = ok(h, c, "ui.commands", json!({}));
    let steps = commands["commands"].as_array().unwrap().iter().filter(|c| c["id"] == "edit.undo" || c["id"] == "edit.redo").cloned().collect();
    let app = h.state();
    (document, Value::Array(steps), app.session.get(app.views[0].id).unwrap().saved_bytes().to_vec())
}

fn moss_rotation(bytes: Vec<u8>) -> i32 {
    let mut session = pdfcraft_engine::Session::new();
    let id = session.open("copy.pdf", None, Arc::new(bytes), None).unwrap();
    session.get(id).unwrap().info.pages[0].rotation as i32
}

/// MOSS: the copy holds the unsaved work and opens; the document stays the file it is, as unsaved as it was, with its undo steps.
#[test]
fn moss_save_copy_writes_the_document_as_it_stands_and_leaves_it_as_it_is() {
    let files = Arc::new(ScriptedFiles::new());
    let (mut h, c) = harness_with_files(2, files.clone());
    ok(&mut h, &c, "ui.command", json!({"id": "page.rotate"}));
    h.run_steps(2);
    let before = moss_standing(&mut h, &c);
    assert_eq!(before.0["dirty"], true);
    let path = "写し/copy.pdf";
    let answer = ok(&mut h, &c, "file.saveCopy", json!({"path": path}));
    let copy = files.file(std::path::Path::new(path)).expect("the copy was written");
    assert_eq!((answer["path"].as_str(), answer["bytes"].as_u64()), (Some(path), Some(copy.len() as u64)));
    assert_eq!(files.written().len(), 1);
    assert_eq!(moss_rotation(copy), 90);
    assert_eq!(moss_standing(&mut h, &c), before);
    ok(&mut h, &c, "ui.command", json!({"id": "edit.undo"}));
    h.run_steps(2);
    ok(&mut h, &c, "file.saveCopy", json!({"path": path}));
    assert_eq!(moss_rotation(files.file(std::path::Path::new(path)).unwrap()), 0, "undo went back over the copy");
}

/// MOSS: on the disk the copy replaces what is there whole, and a refused one leaves that, and the document, as they were.
#[test]
fn moss_save_copy_that_fails_or_has_no_place_leaves_everything_as_it_is() {
    let files = Arc::new(ScriptedFiles::new().with_file("held.pdf", b"what was there".to_vec()).failing_writes("held.pdf"));
    let (mut h, c) = harness_with_files(1, files.clone());
    ok(&mut h, &c, "ui.command", json!({"id": "page.rotate"}));
    h.run_steps(2);
    let before = moss_standing(&mut h, &c);
    for params in [json!({}), json!({"path": " "}), json!({"path": 7}), json!({"path": "a.pdf", "copy": true}), json!({"path": "held.pdf"})] {
        assert!(call(&mut h, &c, "file.saveCopy", params.clone()).is_err(), "{params}");
    }
    assert_eq!(files.file(std::path::Path::new("held.pdf")).unwrap(), b"what was there");
    assert!(files.written().is_empty());
    assert_eq!(moss_standing(&mut h, &c), before);

    let dir = std::env::temp_dir().join(format!("moss-pdf-copy-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let (own, copy) = (dir.join("own.pdf"), dir.join("copy.pdf"));
    std::fs::write(&own, fixture(1)).unwrap();
    std::fs::write(&copy, b"an older copy").unwrap();
    let (mut h, c) = harness_pages(1);
    ok(&mut h, &c, "ui.open", json!({"path": own.to_str().unwrap()}));
    h.run_steps(4);
    ok(&mut h, &c, "ui.command", json!({"id": "page.rotate"}));
    h.run_steps(2);
    let refused = call(&mut h, &c, "file.saveCopy", json!({"path": own.to_str().unwrap()})).unwrap_err();
    assert!(refused.contains("own file"), "{refused}");
    assert_eq!(std::fs::read(&own).unwrap(), fixture(1));
    ok(&mut h, &c, "file.saveCopy", json!({"path": copy.to_str().unwrap()}));
    assert_eq!(moss_rotation(std::fs::read(&copy).unwrap()), 90);
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2, "no part of a file is left beside it");
    std::fs::remove_dir_all(&dir).unwrap();
}

/// MOSS: in a page the copy is handed over as one, never as a save; without a document there is nothing to copy.
#[test]
fn moss_save_copy_goes_to_the_page_as_a_copy() {
    let (mut h, c) = harness_pages(1);
    ok(&mut h, &c, "ui.command", json!({"id": "page.rotate"}));
    h.run_steps(2);
    let got = std::rc::Rc::new(std::cell::RefCell::new(Vec::<(String, Vec<u8>, bool)>::new()));
    let sink = got.clone();
    h.state_mut().host_save = Some(Box::new(|_, _, _| panic!("a copy is not a save")));
    h.state_mut().host_copy = Some(Box::new(move |name, bytes, as_copy| {
        sink.borrow_mut().push((name.to_owned(), bytes.to_vec(), as_copy));
        Ok(())
    }));
    let before = moss_standing(&mut h, &c);
    ok(&mut h, &c, "file.saveCopy", json!({"path": "kept.pdf"}));
    let (name, bytes, as_copy) = got.borrow_mut().remove(0);
    assert_eq!((name.as_str(), moss_rotation(bytes), as_copy), ("kept.pdf", 90, true));
    h.state_mut().host_copy = Some(Box::new(|_, _, _| Err("the page is gone".into())));
    assert_eq!(call(&mut h, &c, "file.saveCopy", json!({"path": "kept.pdf"})).unwrap_err(), "the page is gone");
    assert_eq!(moss_standing(&mut h, &c), before);
}
'''
    open(p, "w", encoding="utf-8", newline="").write(s)
