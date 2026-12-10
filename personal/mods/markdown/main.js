// A file viewer pane: .md renders as Markdown, other text files as highlighted code.
// props { file } is the file to show (forward slashes on Windows).
import { View, div } from "gpui-kit";
import { v_flex, TextView, Editor, EditorState } from "gpui-base";
import { props, readTextFile, theme, settings } from "herdr";

const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };

export default class Viewer extends View {
  init(_props, cx) {
    this.path = null; this.text = null; this.code = null; this.error = null;
    const { file } = props() || {};
    if (!file) { this.error = "No file given (props: { file })"; return; }
    this.path = file.replace(/\\/g, "/");   // readTextFile needs forward slashes on Windows
    cx.spawn(async cx => {
      try {
        const raw = await readTextFile(this.path);
        if (raw.includes("\0")) { this.error = "Binary file · no text preview"; cx.notify(); return; }
        const body = raw.length > 400000 ? raw.slice(0, 400000) + "\n… (file truncated)" : raw;
        const name = this.path.split("/").pop(), ext = name.includes(".") ? name.split(".").pop() : "txt";
        if (ext === "md" || ext === "markdown") this.text = body;
        else {
          const t = theme();
          this.code = EditorState.new({ language: LANG[ext] ?? ext, readonly: true, value: body,
            syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
        }
      } catch {
        this.error = "Cannot read: " + file;
      }
      cx.notify();
    });
  }

  render(_cx) {
    const t = theme(), font = this.code ? settings() : null;
    const name = this.path ? this.path.split(/[\\/]/).pop() : "Viewer";
    return v_flex().id("md").size_full().min_h(0).bg(t.background).text_color(t.foreground)
      .child(div().id("md-title").flex_none().px(12).py(8).text_size(12).text_color(t.muted).truncate().child(name))
      .when(this.text !== null, el => el.child(div().id("md-body").flex_1().min_h(0).overflow_y_scrollbar().px(12).pb(12)
        .child(TextView.markdown("md-text", this.text))))
      .when(this.code !== null, el => el.child(Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0)))
      .when(this.text === null && this.code === null, el => el.child(div().p(12).text_size(12).text_color(t.dim).child(this.error ?? "Loading…")));
  }
}
