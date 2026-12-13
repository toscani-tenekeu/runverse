//! The application state every handler gets (`State(app): State<AppState>`): core services plus one state
//! struct per group. Group states live in their own files (`limits::State`, `fuel::State`,
//! `workspace::State`, `db::State`), so groups never edit this file to add fields.

use std::ops::Deref;
use std::sync::{Arc, OnceLock, Weak};

use crate::auth::Auth;
use crate::config::Config;
use crate::hosted::{Hosted, NotHosted};
use crate::piston::Piston;
use crate::store::Store;
use crate::{db, fuel, limits, workspace};

pub struct App {
    pub config: Config,
    /// `$DATA_DIR/runverse.db` (links, and every group's tables).
    pub store: Store,
    pub auth: Auth,
    pub piston: Piston,
    /// Shared outbound HTTP client (Piston, Turnstile, KmerHosting).
    pub http: reqwest::Client,
    /// server.ts's 30-second cache of Piston's installed runtimes: (fetched at, list).
    pub runtimes: std::sync::Mutex<Option<(i64, Vec<crate::piston::PistonRuntime>)>>,
    hosted: OnceLock<Arc<dyn Hosted>>,
    pub workspace: workspace::State,
    pub limits: limits::State,
    pub db: db::State,
    pub fuel: fuel::State,
}

/// Cheap to clone (an `Arc`).
#[derive(Clone)]
pub struct AppState(Arc<App>);

impl Deref for AppState {
    type Target = App;
    fn deref(&self) -> &App {
        &self.0
    }
}

/// A handle that does not keep the app alive (for background tasks that should end with it).
#[derive(Clone)]
pub struct WeakAppState(Weak<App>);

impl WeakAppState {
    pub fn upgrade(&self) -> Option<AppState> {
        self.0.upgrade().map(AppState)
    }
}

impl AppState {
    /// Opens the store and builds every group's state (each creates its tables, as the TS modules did on import).
    pub fn new(config: Config) -> anyhow::Result<Self> {
        let store = Store::open(&config.data_dir)?;
        let http = reqwest::Client::builder().build()?;
        let workspace = workspace::State::new(&config, &store)?;
        let limits = limits::State::new(&config, &store)?;
        let db = db::State::new(&config, &store)?;
        let fuel = fuel::State::new(&config, &store)?;
        Ok(AppState(Arc::new(App {
            auth: Auth::new(&config.data_dir, config.auth_start_enabled),
            piston: Piston::new(config.piston_url.clone(), http.clone()),
            http,
            runtimes: Default::default(),
            store,
            hosted: OnceLock::new(),
            workspace,
            limits,
            db,
            fuel,
            config,
        })))
    }

    /// The hosted-plans hooks: the fuel group's once installed, the self-hosted defaults until then.
    pub fn hosted(&self) -> &dyn Hosted {
        static DEFAULT: NotHosted = NotHosted;
        match self.0.hosted.get() {
            Some(h) => h.as_ref(),
            None => &DEFAULT,
        }
    }

    /// Installs the hosted-plans hooks (once, at fuel init). Later calls are ignored.
    pub fn set_hosted(&self, hosted: Arc<dyn Hosted>) {
        let _ = self.0.hosted.set(hosted);
    }

    pub fn downgrade(&self) -> WeakAppState {
        WeakAppState(Arc::downgrade(&self.0))
    }
}
