// What this fork changes in Equicord's updater: the repository its builds come from, how often it
// looks for one, how it downloads one, and the card that stays in Discord until the user restarts or puts it off.
// Also the button in the server list, drawn to its own layout, and the way to a quest on Discord's Quests page.

use std::ffi::c_void;
use std::ops::ControlFlow;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::api::rest::Response;
use crate::components::artwork;
use crate::components::gpui::{Div, Gpui};
use crate::log;
use crate::patches::locate::functions_referencing;
use crate::patches::relaunch;
use crate::plugin_api::notifications::{self, card};
use crate::plugin_api::surface_classes;
use crate::utils::flow::{self, Value as Holds};
use crate::utils::image::Image;
use crate::utils::ops::{Op, Target};

pub const REPO: &str = "tvnclr/QuestList-Phoenix";
pub const REPO_URL: &str = "https://github.com/tvnclr/QuestList-Phoenix";
pub const BUILD_URL: &str = concat!(
    "https://github.com/tvnclr/QuestList-Phoenix/commit/",
    env!("EQUICORD_GIT_HASH")
);

/// Set for a build of the dev channel, which has one release that every build replaces. Its files have names of their
/// own, so that a stable build never takes one for an update.
const DEV: bool = match option_env!("QUESTLIST_DEV") {
    Some(set) => !set.is_empty(),
    None => false,
};
pub const DLL: &str = if DEV { "equicord-dev.dll" } else { "equicord.dll" };
pub const RELEASES: &str = if DEV {
    "https://api.github.com/repos/tvnclr/QuestList-Phoenix/releases/tags/questlist-dev"
} else {
    "https://api.github.com/repos/tvnclr/QuestList-Phoenix/releases?per_page=20"
};

const FIRST_CHECK: Duration = Duration::from_secs(60);
const CHECK_EVERY: Duration = Duration::from_secs(60 * 60);
const DOWNLOAD_LIMIT: Duration = Duration::from_secs(10 * 60);
const RETRY_MINUTES: [u64; 4] = [1, 5, 15, 30];

const REDRAW_SOON: Duration = Duration::from_millis(250);
const REDRAW_LATER: Duration = Duration::from_secs(15);

const WIDTH: f32 = 340.0;
const SLIDE: f32 = 28.0;
const MOTION: Duration = Duration::from_millis(320);
const FRAME: Duration = Duration::from_millis(16);

const SURFACE: [f32; 4] = [0.65, 0.05, 0.14, 1.0];
const TEXT: [f32; 4] = [0.0, 0.0, 1.0, 1.0];
const BODY: [f32; 4] = [0.0, 0.0, 0.8, 1.0];
const ACCENT: [f32; 4] = [0.992, 0.86, 0.64, 1.0];
const ACCENT_TINT: [f32; 4] = [0.992, 0.86, 0.64, 0.16];

// Mana button variants and size.
const SECONDARY: u8 = 1;
const DANGER: u8 = 2;
const SMALL: u8 = 1;

const LATER_ID: &str = "questlist-later";
const ACCEPT_ID: &str = "questlist-accept";

const TILE: f32 = 40.0;
const LIST_ART: &str = "equicord/questlist/list.svg";
const TILE_GROUP: &str = "questlist-tile";
const TILE_COLOR: [f32; 4] = [0.0, 0.0, 1.0, 0.11];
const LIST_COLOR: [f32; 4] = [0.667, 0.714, 0.918, 1.0];
const BLURPLE: [f32; 4] = [0.653, 0.856, 0.647, 1.0];

#[derive(Clone, Copy)]
enum Offer {
    Restart,
    Update(fn()),
}

impl Offer {
    fn words(self) -> [&'static str; 3] {
        match self {
            Offer::Restart => [
                "QuestList updated",
                "Restart Discord to use the new version.",
                "Restart now",
            ],
            Offer::Update(_) => [
                "QuestList update available",
                "Install it now, then restart Discord.",
                "Update now",
            ],
        }
    }
}

#[derive(Clone, Copy)]
struct Shown {
    offer: Offer,
    since: Instant,
    leaving: bool,
}

static CARD: Mutex<Option<Shown>> = Mutex::new(None);
static OFFERED: AtomicBool = AtomicBool::new(false);

fn shown() -> MutexGuard<'static, Option<Shown>> {
    CARD.lock().unwrap_or_else(|err| err.into_inner())
}

/// The release published last that has `asset`. The first ones here are pre-releases, which GitHub leaves out of
/// `releases/latest`. The dev channel asks for its one release, which comes without a list.
pub fn newest<'a>(releases: &'a Value, asset: &str) -> Option<&'a Value> {
    releases
        .as_array()
        .map_or(std::slice::from_ref(releases), Vec::as_slice)
        .iter()
        .filter(|release| release["draft"] != true)
        .filter(|release| {
            let mut assets = release["assets"].as_array().into_iter().flatten();
            assets.any(|found| found["name"] == asset)
        })
        .max_by_key(|release| release["published_at"].as_str())
}

/// Equicord's own requests end after 15 seconds or 10 MiB, and a build is larger than that.
pub fn download(request: &Value, size: usize, done: impl FnOnce(Result<Response, String>) + Send + 'static) {
    let url = request["path"].as_str().unwrap_or_default().to_owned();
    std::thread::spawn(move || done(read(&url, size)));
}

fn read(url: &str, size: usize) -> Result<Response, String> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(DOWNLOAD_LIMIT))
        .https_only(!cfg!(test))
        .max_redirects(5)
        .http_status_as_error(false)
        .build()
        .into();
    let mut response = agent
        .get(url)
        .header("Accept", "application/octet-stream")
        .call()
        .map_err(|err| format!("download failed: {err}"))?;
    let status = response.status().as_u16();
    let bytes = response
        .body_mut()
        .with_config()
        .limit(size as u64 + 1)
        .read_to_vec()
        .map_err(|err| format!("download broke off: {err}"))?;
    Ok(Response {
        status,
        headers: Default::default(),
        text: String::new(),
        bytes,
    })
}

/// How long to wait for the next check after `failures` failed ones in a row.
fn pause(failures: usize) -> Duration {
    match failures {
        0 => CHECK_EVERY,
        failures => Duration::from_secs(60 * RETRY_MINUTES[(failures - 1).min(RETRY_MINUTES.len() - 1)]),
    }
}

/// Checks now and then for as long as Discord runs.
pub fn watch(check: fn(), failed: fn() -> bool) {
    // Phoenix's HTTP client is not ready this early.
    std::thread::spawn(move || {
        let mut failures = 0;
        std::thread::sleep(FIRST_CHECK);
        loop {
            check();
            // A check and its download answer later, on other threads.
            std::thread::sleep(FIRST_CHECK);
            failures = if failed() { failures + 1 } else { 0 };
            std::thread::sleep(pause(failures));
        }
    });
}

/// `equicord.native.questList(message)` hands a message to every plugin, for QuestList and Questify to talk.
pub fn register() {
    crate::plugins::natives::register("questList", |args| {
        crate::bridge::dispatch_event("equicord:questlist", args[0].clone());
        Ok(Value::Null)
    });
}

static OPEN_LINK: AtomicUsize = AtomicUsize::new(0);

/// Phoenix opens a discord:// link that was clicked outside of it through a function of the link's text and the App.
/// Of the ones that call the router, it is the one that passes both on as they came, with 0 for a link from outside.
fn locate_open_link(image: &Image) -> Result<usize, String> {
    let routers = functions_referencing(image, b"deep link: nothing in the app");
    let [router] = routers.iter().copied().collect::<Vec<_>>()[..] else {
        return Err(format!("the link router is not unique ({} matches)", routers.len()));
    };
    let passed = [Holds::Argument(0), Holds::Argument(1), Holds::Constant(0), Holds::Argument(2)];
    let mut opens: Vec<usize> = image
        .callers(router)
        .into_iter()
        .filter_map(|site| image.function_bounds(site))
        .filter(|&(start, end)| {
            flow::walk(image, start, end, |insn, state| match insn.op {
                Op::Call(Target::Direct(target)) if target == router => {
                    ControlFlow::Break([1, 2, 3, 4].map(|n| state.argument(n)) == passed)
                }
                _ => ControlFlow::Continue(()),
            }) == Some(true)
        })
        .map(|(start, _)| start)
        .collect();
    opens.sort_unstable();
    opens.dedup();
    match opens[..] {
        [open] => Ok(open),
        _ => Err(format!("the way in for links is not unique ({} matches)", opens.len())),
    }
}

/// `equicord.native.questListOpen(id)` opens Discord's Quests page, at a quest when there is an id. Without it, or when
/// it returns false, a discord:// link does the same through a second Discord.
pub fn install(image: &Image) -> String {
    let open = match locate_open_link(image) {
        Ok(open) => open,
        Err(err) => return format!("questlist: {err}"),
    };
    OPEN_LINK.store(open, Ordering::Relaxed);
    crate::plugins::natives::register("questListOpen", |args| {
        let link = quest_link(&args[0])?;
        Ok(Value::Bool(notifications::run_on_app(move |app| open_link(app, &link))))
    });
    format!("questlist: opens links at {:#x}", open - image.base)
}

fn quest_link(id: &Value) -> Result<String, String> {
    match id {
        Value::Null => Ok("discord://-/quest-home".to_owned()),
        Value::String(id) if !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_digit()) => {
            Ok(format!("discord://-/quest-home#{id}"))
        }
        _ => Err("questListOpen: argument 1 is not a quest id".to_owned()),
    }
}

fn open_link(app: *mut c_void, link: &str) {
    // SAFETY: the located function takes a &str and the App, and app tasks run on the main thread with the live App.
    unsafe {
        let open: extern "C-unwind" fn(*const u8, usize, *mut c_void) =
            std::mem::transmute(OPEN_LINK.load(Ordering::Relaxed));
        open(link.as_ptr(), link.len(), app);
    }
}

/// An update is installed and waits for a restart.
pub fn updated() {
    show(Offer::Restart);
}

/// Automatic updates are off and there is a new version. Offered once per run.
pub fn available(update: fn()) {
    if !OFFERED.swap(true, Ordering::Relaxed) {
        show(Offer::Update(update));
    }
}

fn show(offer: Offer) {
    if !notifications::CARDS.load(Ordering::Relaxed) {
        let [title, body, _] = offer.words();
        return notifications::show(format!("{title}. {body}"));
    }
    *shown() = Some(Shown {
        offer,
        since: Instant::now(),
        leaving: false,
    });
    animate();
    notifications::wake();
}

fn leave() {
    if let Some(card) = shown().as_mut().filter(|card| !card.leaving) {
        card.since = Instant::now();
        card.leaving = true;
    }
    animate();
}

fn animate() {
    std::thread::spawn(|| {
        let started = Instant::now();
        while started.elapsed() < MOTION + FRAME * 2 {
            card::redraw();
            std::thread::sleep(FRAME);
        }
        shown().take_if(|card| card.leaving && card.since.elapsed() >= MOTION);
        card::redraw();
    });
}

fn on_later(_: &str) {
    leave();
}

fn on_accept(_: &str) {
    let Some(card) = *shown() else {
        return;
    };
    match card.offer {
        Offer::Restart => relaunch::request(),
        Offer::Update(update) => {
            leave();
            update();
        }
    }
}

/// How much of the card shows, from 0 to 1.
fn presence(elapsed: Duration, leaving: bool) -> f32 {
    let done = (elapsed.as_secs_f32() / MOTION.as_secs_f32()).min(1.0);
    let eased = 1.0 - (1.0 - done).powi(3);
    if leaving { 1.0 - eased } else { eased }
}

fn frame(g: &Gpui, offer: Offer) -> Div {
    let [title, body, accept] = offer.words();
    let icon = g.style(g.flex(g.div()), |style| {
        style.px::<2>(style.layout.size, 40.0);
        style.px::<4>(style.layout.corner_radii, 10.0);
        style.put(style.layout.align_items, 4u8);
        style.put(style.layout.justify_content, 4u8);
        style.flex_shrink(0.0);
        style.background(ACCENT_TINT);
    });
    let icon = g.child(icon, g.hover_icon("icons/ListBullets.svg", 22.0, ACCENT, ACCENT));
    let words = g.child(g.stack(2.0), g.text(title, 16.0, 600.0, TEXT));
    let words = g.style(g.child(words, g.text(body, 14.0, 0.0, BODY)), |style| {
        style.flex_grow(1.0);
        style.flex_shrink(1.0);
        style.px::<1>(style.layout.min_size, 0.0);
    });
    let header = g.style(g.flex(g.div()), |style| {
        style.put(style.layout.align_items, 4u8);
        style.px::<2>(style.layout.gap, 12.0);
    });
    let header = g.child(g.child(header, icon), words);

    let buttons = g.style(g.flex(g.div()), |style| {
        style.put(style.layout.justify_content, 1u8);
        style.px::<2>(style.layout.gap, 8.0);
    });
    let buttons = g.button_for_icon_owned(buttons, LATER_ID, "", "Later", SECONDARY, SMALL, None, on_later);
    let buttons = g.button_for_icon_owned(buttons, ACCEPT_ID, "", accept, DANGER, SMALL, None, on_accept);

    let frame = g.style(g.stack(14.0), |style| {
        style.px::<1>(style.layout.size, WIDTH);
        style.px::<4>(style.layout.padding, 16.0);
        style.px::<4>(style.layout.corner_radii, 10.0);
        style.border();
        style.background(SURFACE);
    });
    g.block_mouse(g.child(g.child(frame, header), buttons))
}

/// Drawn with Equicord's notification cards, in the corner they do not use.
pub fn overlay() -> Option<[u64; 4]> {
    let card = (*shown())?;
    let g = Gpui;
    let elapsed = card.since.elapsed();
    let presence = presence(elapsed, card.leaving);
    let mut frame = frame(&g, card.offer);
    if elapsed < MOTION {
        frame = g.child(frame, card::animation_tick(&g, u64::MAX));
    }
    let bottom = crate::api::settings_model::value("notifications.position")
        .is_some_and(|position| position.as_str() == Some("top-right"));
    let height = card::window_size().filter(|_| bottom).map(|[_, height]| height);
    let corner = g.style(g.stack(0.0), |style| {
        style.put(style.layout.position, 1u8);
        style.px::<1>(style.layout.inset, 0.0);
        style.px::<1>(style.layout.inset + 8, -card::CAPTIONS - SLIDE * (1.0 - presence));
        style.px::<1>(style.layout.size, WIDTH + 32.0);
        style.px::<4>(style.layout.padding, 16.0);
        style.put(style.layout.opacity, 1u32);
        style.put(style.layout.opacity + 4, presence);
        if let Some(height) = height {
            style.px::<1>(style.layout.size + 8, height);
            style.put(style.layout.justify_content, 1u8);
        } else {
            style.px::<1>(style.layout.padding, 48.0);
        }
    });
    g.deferred(g.child(corner, frame))
}

/// The count the rail should show, the one it drew last, and whether a thread is asking for it.
struct Count {
    wanted: String,
    drawn: String,
    asking: bool,
}

static COUNT: Mutex<Count> = Mutex::new(Count {
    wanted: String::new(),
    drawn: String::new(),
    asking: false,
});

fn count_state() -> MutexGuard<'static, Count> {
    COUNT.lock().unwrap_or_else(|err| err.into_inner())
}

/// The rail keeps what it drew until the mouse reaches it, whatever view is notified. Only a redraw of the whole
/// window gets through, asked for until the tile was drawn with `count`.
pub fn redraw_tile(count: String) {
    let mut state = count_state();
    state.wanted = count;
    if state.asking || state.wanted == state.drawn {
        return;
    }
    state.asking = true;
    drop(state);
    std::thread::spawn(|| {
        for attempt in 1u32.. {
            std::thread::sleep(if attempt <= 20 { REDRAW_SOON } else { REDRAW_LATER });
            let mut state = count_state();
            if state.wanted == state.drawn {
                state.asking = false;
                return log(&format!("questlist: counter drawn after {} requests", attempt - 1));
            }
            drop(state);
            surface_classes::redraw();
        }
    });
}

/// The button of the quest list. `count` is empty when nothing is open.
pub fn tile(g: &Gpui, arg: &'static str, tooltip: &str, count: &str, click: fn(&'static str)) -> Div {
    count_state().drawn = count.to_owned();
    static DRAWN: std::sync::Once = std::sync::Once::new();
    DRAWN.call_once(|| artwork::add(LIST_ART, &include_bytes!("assets/questlist.svg")[..]));
    let layer = |tile: [f32; 4], list: [f32; 4]| {
        g.style(g.hover_icon(LIST_ART, TILE, list, list), |style| {
            style.px::<4>(style.layout.corner_radii, 12.0);
            style.background(tile);
        })
    };
    let hovered = g.style(layer(BLURPLE, TEXT), |style| {
        style.put(style.layout.position, 1u8);
        style.px::<4>(style.layout.inset, 0.0);
        style.put(style.layout.opacity, 1u32);
        style.put(style.layout.opacity + 4, 0.0f32);
    });
    let hovered = g.group_hover(hovered, TILE_GROUP, |style| {
        style.put(style.layout.opacity, 1u32);
        style.put(style.layout.opacity + 4, 1.0f32);
    });
    let mut face = g.child(g.group(layer(TILE_COLOR, LIST_COLOR), TILE_GROUP), hovered);
    if !count.is_empty() {
        let width = match count.len() {
            1 => 16.0,
            2 => 22.0,
            _ => 28.0,
        };
        let badge = g.style(g.flex(g.text(count, 12.0, 700.0, TEXT)), |style| {
            style.put(style.layout.position, 1u8);
            style.px::<1>(style.layout.inset + 8, -2.0);
            style.px::<1>(style.layout.inset + 16, -2.0);
            style.px::<1>(style.layout.size, width);
            style.px::<1>(style.layout.size + 8, 16.0);
            style.put(style.layout.align_items, 4u8);
            style.put(style.layout.justify_content, 4u8);
            style.px::<4>(style.layout.corner_radii, 8.0);
            style.background(BLURPLE);
        });
        face = g.child(face, badge);
    }
    g.child(face, g.cover_button(arg, tooltip, 2, click))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_release_published_last_with_the_asset_is_the_newest() {
        let release = |tag: &str, day: &str, draft: bool, asset: &str| {
            json!({
                "tag_name": tag,
                "published_at": format!("2026-12-{day}T00:00:00Z"),
                "draft": draft,
                "prerelease": true,
                "assets": [{ "name": asset }],
            })
        };
        let releases = json!([
            release("old", "27", false, "equicord.dll"),
            release("newest", "29", false, "equicord.dll"),
            release("draft", "30", true, "equicord.dll"),
            release("without", "31", false, "notes.txt"),
            release("questlist-dev", "31", false, "equicord-dev.dll"),
        ]);
        assert_eq!(newest(&releases, "equicord.dll").unwrap()["tag_name"], "newest");
        let dev = release("questlist-dev", "31", false, "equicord-dev.dll");
        assert_eq!(newest(&dev, "equicord-dev.dll").unwrap()["tag_name"], "questlist-dev");
        assert!(newest(&json!([]), "equicord.dll").is_none());
        assert!(newest(&json!({ "message": "made up" }), "equicord.dll").is_none());
    }

    #[test]
    fn a_build_larger_than_equicords_limit_downloads_whole_through_a_redirect() {
        use std::io::{Read, Write};
        const SIZE: usize = 12 << 20;
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", server.local_addr().unwrap());
        let target = format!("{url}/build");
        std::thread::spawn(move || {
            let answers = [
                (format!("302 Found\r\nLocation: {target}"), Vec::new()),
                ("200 OK".to_owned(), vec![7u8; SIZE]),
            ];
            for (head, body) in answers {
                let (mut stream, _) = server.accept().unwrap();
                let _ = stream.read(&mut [0; 4096]).unwrap();
                let length = body.len();
                write!(
                    stream,
                    "HTTP/1.1 {head}\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n"
                )
                .unwrap();
                stream.write_all(&body).unwrap();
            }
        });
        let response = read(&url, SIZE).unwrap();
        assert_eq!((response.status, response.bytes.len()), (200, SIZE));
    }

    #[test]
    fn locates_the_way_in_for_links() {
        let Some((_memory, image)) = crate::utils::image::testing::load("EQUICORD_TEST_PE") else {
            return;
        };
        let open = locate_open_link(&image).unwrap();
        println!("opens links at {:#x}", open - image.base);
    }

    #[test]
    fn only_a_quest_id_becomes_a_link() {
        assert_eq!(quest_link(&Value::Null).unwrap(), "discord://-/quest-home");
        assert_eq!(quest_link(&json!("12")).unwrap(), "discord://-/quest-home#12");
        for wrong in [json!(""), json!("12/../shop"), json!(12)] {
            assert!(quest_link(&wrong).is_err());
        }
    }

    #[test]
    fn a_failed_check_is_tried_again_sooner_than_the_next_hour() {
        let minutes = |failures| pause(failures).as_secs() / 60;
        assert_eq!([0, 1, 2, 3, 4, 9].map(minutes), [60, 1, 5, 15, 30, 30]);
    }

    #[test]
    fn phoenix_is_served_the_list_icon_only_under_equicords_folder() {
        assert!(LIST_ART.starts_with("equicord/"));
    }

    #[test]
    fn the_card_eases_in_and_out() {
        assert_eq!(presence(Duration::ZERO, false), 0.0);
        assert_eq!(presence(MOTION, false), 1.0);
        assert_eq!(presence(Duration::ZERO, true), 1.0);
        assert_eq!(presence(MOTION * 2, true), 0.0);
        assert!(presence(MOTION / 2, false) > 0.8);
    }
}
