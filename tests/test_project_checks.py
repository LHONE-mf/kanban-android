"""Fast, dependency-free regression tests for the WebView bundle and Android project."""
import importlib.util
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]
BUILDER = ROOT / "tools" / "build_kanban_js.py"
spec = importlib.util.spec_from_file_location("build_kanban_js", BUILDER)
build = importlib.util.module_from_spec(spec)
spec.loader.exec_module(build)


class BundleTests(unittest.TestCase):
    def test_bundle_is_up_to_date(self):
        expected = "".join(
            (build.SOURCE / part).read_text(encoding="utf-8")
            for part in build.PARTS
        )
        self.assertEqual(build.OUTPUT.read_text(encoding="utf-8"), expected)

    def test_check_rejects_stale_bundle(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as folder:
            source = Path(folder) / "source"
            source.mkdir()
            for part in build.PARTS:
                (source / part).write_text("/* " + part + " */\n", encoding="utf-8")
            output = Path(folder) / "kanban.js"
            output.write_text("outdated", encoding="utf-8")
            original_source, original_output, original_argv = build.SOURCE, build.OUTPUT, sys.argv
            try:
                build.SOURCE, build.OUTPUT = source, output
                sys.argv = ["build_kanban_js.py", "--check"]
                self.assertEqual(build.main(), 1)
                sys.argv = ["build_kanban_js.py"]
                self.assertEqual(build.main(), 0)
                sys.argv = ["build_kanban_js.py", "--check"]
                self.assertEqual(build.main(), 0)
            finally:
                build.SOURCE, build.OUTPUT, sys.argv = original_source, original_output, original_argv


class AndroidProjectTests(unittest.TestCase):
    def test_manifest_is_well_formed_and_has_activity(self):
        manifest = ET.parse(ROOT / "app/src/main/AndroidManifest.xml").getroot()
        self.assertEqual(manifest.tag, "manifest")
        ns = "{http://schemas.android.com/apk/res/android}"
        activities = manifest.findall(".//activity")
        self.assertTrue(any(a.get(ns + "name", "").endswith("MainActivity") for a in activities))
        self.assertFalse(any(a.get(ns + "name", "").endswith("NearbyActivity") for a in activities))
        # Audio notes still require microphone permission; BLE permissions must not return.
        permissions = {p.get(ns + "name") for p in manifest.findall("uses-permission")}
        self.assertIn("android.permission.RECORD_AUDIO", permissions)
        self.assertFalse(any("BLUETOOTH" in p or p == "android.permission.ACCESS_FINE_LOCATION"
                             for p in permissions if p))

    def test_fileprovider_paths_are_restricted(self):
        paths = ET.parse(ROOT / "app/src/main/res/xml/editable_file_paths.xml").getroot()
        self.assertEqual(paths.tag, "paths")
        self.assertEqual(len(paths), 2)
        self.assertEqual([p.tag for p in paths], ["cache-path", "cache-path"])
        self.assertEqual({p.attrib.get("path") for p in paths}, {"editable/", "viewed/"})
        self.assertEqual({p.attrib.get("name") for p in paths}, {"editable", "viewed"})


class UiRegressionTests(unittest.TestCase):
    """Source-level contracts; these are not screenshot or emulator tests."""

    @classmethod
    def setUpClass(cls):
        assets = ROOT / "app/src/main/assets"
        android = ROOT / "app/src/main/java/com/kanban/offline"
        cls.html = (assets / "kanban.html").read_text(encoding="utf-8")
        cls.css = (assets / "kanban.css").read_text(encoding="utf-8")
        cls.design_css = (assets / "design-system.css").read_text(encoding="utf-8")
        cls.theme_js = (
            ROOT / "app/src/main/js-src/media-dialogs.js"
        ).read_text(encoding="utf-8")
        cls.main = (android / "MainActivity.kt").read_text(encoding="utf-8")

    def test_kanban_loads_shared_styles_and_script(self):
        for asset in ("kanban.css", "design-system.css", "kanban.js"):
            with self.subTest(asset=asset):
                self.assertIn(asset, self.html)

    def test_web_theme_has_both_palettes_and_persists(self):
        self.assertIn('[data-theme="dark"]', self.css)
        self.assertIn(':root[data-theme="dark"]', self.design_css)
        self.assertIn('document.documentElement.setAttribute(\'data-theme\', t)', self.theme_js)
        self.assertIn("localStorage.setItem('kanban_theme', t)", self.theme_js)

    def test_comrade_dark_brand_palette(self):
        # Source-level theme contract, not a device rendering test.
        dark = self.design_css.split(':root[data-theme="dark"] {', 1)[1].split('}', 1)[0]
        self.assertIn('--bg: #0b0b0d', dark)
        self.assertIn('--btn-bg: var(--brand-fill)', dark)
        self.assertIn('--btn-text: var(--brand-on-fill)', dark)
        self.assertIn('--accent: #ff746c', dark)
        self.assertIn('--brand-fill: #b91c1c', dark)
        self.assertIn('--brand-on-fill: #ffffff', dark)
        self.assertIn(':root[data-theme="dark"] .view-tab.active::after', self.design_css)
        self.assertIn(':root[data-theme="dark"] body.japanese-learning .choices button.correct', self.design_css)
        self.assertIn('Color.rgb(255, 116, 108) else Color.rgb(23, 23, 23)', self.main)
        self.assertIn('R.color.comrade_icon_background', self.main)
        # Brand accents never replace the three semantic status colors.
        self.assertIn('--status-progress: #60a5fa; --status-done: #34d399', self.css)
        self.assertNotIn('--status-done:', self.design_css)

    def test_native_theme_bridge(self):
        self.assertIn("KanbanTheme.postMessage(t)", self.main)
        self.assertIn('applyMiniTheme(message.data == "dark")', self.main)

    def test_removed_bluetooth_chat_does_not_return(self):
        self.assertNotIn("Чат по Bluetooth", self.main)
        self.assertNotIn("NearbyActivity", self.main)
        self.assertFalse((ROOT / "app/src/main/java/com/kanban/offline/NearbyActivity.kt").exists())
        manifest = (ROOT / "app/src/main/AndroidManifest.xml").read_text(encoding="utf-8")
        self.assertNotIn(".NearbyActivity", manifest)
        self.assertNotIn("android.permission.BLUETOOTH", manifest)

    def test_japanese_banner_controls_follow_theme(self):
        self.assertIn('findViewWithTag<Button>("mini_close")', self.main)
        self.assertIn('findViewWithTag<LinearLayout>("mini_answers")', self.main)
        self.assertIn("styleThemeButton(it, dark)", self.main)
        self.assertIn("applyMiniTheme(miniDarkTheme)", self.main)

    def test_card_priority_is_top_aligned_and_always_visible(self):
        views = (ROOT / "app/src/main/js-src/views.js").read_text(encoding="utf-8")
        self.assertIn('class="task-card-meta"', views)
        self.assertIn("priority === 'none' ? 'Без приоритета'", views)
        self.assertIn("card.setAttribute('aria-label',", views)
        self.assertIn(".task-card-meta {", self.css)
        self.assertIn(".task-priority.p-none", self.css)

    def test_mobile_board_keeps_vertical_room_and_japanese_panel_is_optional(self):
        self.assertIn("overflow-x:auto; overflow-y:hidden; padding:6px 10px;", self.css)
        self.assertIn(".toolbar > * { flex-shrink:0; }", self.css)
        self.assertIn(".column { height:100%; max-height:100%; min-height:0; }", self.css)
        self.assertIn("private var miniExpanded = false", self.main)
        self.assertIn("if (miniExpanded && !bannerDismissedThisSession", self.main)
        self.assertIn('contentDescription = "Показать или скрыть японское задание"', self.main)

    def test_daily_plan_is_cross_board_and_keeps_existing_storage(self):
        source = (ROOT / "app/src/main/js-src/daily-plan.js").read_text(encoding="utf-8")
        android = (ROOT / "app/src/main/js-src/android-extras.js").read_text(encoding="utf-8")
        self.assertIn("function comradeDayCandidates(", source)
        self.assertIn("function comradeDayDraft(", source)
        self.assertIn("async function comradePersistDay(", source)
        self.assertIn("comrade_day_plan_v1", source)
        self.assertIn("dbPutSettingsBulk([[COMRADE_DAY_KEY", source)
        self.assertNotIn("dbPutTask(", source)
        self.assertNotIn("dbPutTasks(", source)
        self.assertIn("dayPlanTasks()", source)
        self.assertIn("comradeOpenDailyPlan();", android)
        self.assertIn("bindDailyPlan();", android)
        self.assertIn('id="myDayBtn"', self.html)
        self.assertIn('id="dayPlanPanel"', self.html)
        self.assertIn('id="dayPlanClose"', self.html)
        self.assertIn(".day-plan-row", self.css)

    def test_ai_experiment_removed_and_original_app_data_preserved(self):
        source_root = ROOT / "app/src/main"
        java = source_root / "java/com/kanban/offline"
        self.assertFalse((java / "KanbanAssistantEngine.kt").exists())
        self.assertFalse((ROOT / "app/src/main/js-src/assistant.js").exists())
        self.assertFalse((ROOT / "tests/test_assistant_planner.js").exists())
        self.assertNotIn("KanbanAssistant", self.main)
        self.assertNotIn("comradeOpen", self.html)
        self.assertNotIn("comradePanel", self.html)
        self.assertNotIn("comradeNative(", self.html)
        self.assertNotIn("GGUF", self.html)
        self.assertNotIn("★ AI", self.html)
        self.assertIn('File(directory,"active.gguf").delete()', self.main)
        self.assertNotIn("indexedDB.deleteDatabase", self.main)
        dependencies = (ROOT / "app/build.gradle.kts").read_text(encoding="utf-8")
        self.assertNotIn("android-ai-kit", dependencies)
        self.assertIn('applicationId = "com.kanban.offline"', dependencies)
        self.assertNotIn("assistant.js", build.PARTS)
        self.assertIn("daily-plan.js", build.PARTS)


if __name__ == "__main__":
    unittest.main()
