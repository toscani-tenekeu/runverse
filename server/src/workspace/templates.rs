//! Project templates (port of `api/src/workspace/templates.ts`). Built by `./scripts/workspaces.sh templates`.

use std::path::PathBuf;

use serde::Serialize;

use super::config::WS;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Template {
    pub id: &'static str,
    pub name: &'static str,
    /// 'PHP' | 'JavaScript' | 'Python' | 'Go' | 'Other'.
    pub group: &'static str,
    pub description: &'static str,
    /// The command that starts the dev server (or runs the program), offered in the terminal.
    pub dev: &'static str,
    /// Dev server port to preview, when there is one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    /// File opened first.
    pub open: &'static str,
}

const fn t(id: &'static str, name: &'static str, group: &'static str, description: &'static str, dev: &'static str, port: Option<u16>, open: &'static str) -> Template {
    Template { id, name, group, description, dev, port, open }
}

pub const TEMPLATES: &[Template] = &[
    t("laravel", "Laravel", "PHP", "Laravel with SQLite, Composer packages installed", "php artisan serve", Some(8000), "routes/web.php"),
    t("php", "PHP", "PHP", "Plain PHP with the built-in web server", "php -S 0.0.0.0:8080", Some(8080), "index.php"),
    t("react", "React", "JavaScript", "Vite + React", "npm run dev", Some(5173), "src/App.jsx"),
    t("vue", "Vue", "JavaScript", "Vite + Vue 3", "npm run dev", Some(5173), "src/App.vue"),
    t("svelte", "Svelte", "JavaScript", "Vite + Svelte", "npm run dev", Some(5173), "src/App.svelte"),
    t("next", "Next.js", "JavaScript", "Next.js App Router, TypeScript, Tailwind", "npm run dev", Some(3000), "app/page.tsx"),
    t("express", "Express", "JavaScript", "Node.js + Express, restarts on save", "npm run dev", Some(3000), "index.js"),
    t("node", "Node.js", "JavaScript", "A plain Node.js program", "node index.js", None, "index.js"),
    t("django", "Django", "Python", "Django in a virtualenv", "python manage.py runserver", Some(8000), "mysite/urls.py"),
    t("flask", "Flask", "Python", "Flask in a virtualenv", "flask --app app run --debug", Some(5000), "app.py"),
    t("fastapi", "FastAPI", "Python", "FastAPI + Uvicorn in a virtualenv", "fastapi dev main.py", Some(8000), "main.py"),
    t("python", "Python", "Python", "A plain Python program", "python main.py", None, "main.py"),
    t("go", "Go", "Go", "A Go module", "go run .", None, "main.go"),
    t("blank", "Empty project", "Other", "An empty folder and a terminal", "ls -la", None, "README.md"),
];

pub fn template_file(id: &str) -> PathBuf {
    PathBuf::from(&WS.root).join("templates").join(format!("{id}.tar.gz"))
}

pub fn available_templates() -> Vec<&'static Template> {
    TEMPLATES.iter().filter(|t| template_file(t.id).exists()).collect()
}

pub fn template_by_id(id: &str) -> Option<&'static Template> {
    TEMPLATES.iter().find(|t| t.id == id)
}
