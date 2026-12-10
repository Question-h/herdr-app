// Ctrl-click a .md path in a terminal: open it rendered, beside the focused pane.
import { run } from "herdr";

export async function handleLink(click) {
  const path = click.link?.path;
  if (!path || !/\.md$/i.test(path)) return "pass";
  run("pane.split", { direction: "right", mod: "markdown", props: { file: path.replace(/\\/g, "/") } });
  return "handled";
}
