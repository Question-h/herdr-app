// Ctrl-click an image path in a terminal: show it beside the focused pane.
import { run } from "herdr";

export async function handleLink(click) {
  const path = click.link?.path;
  if (!path || !/\.(png|jpe?g|gif|bmp|webp|svg|ico|tiff?|avif)$/i.test(path)) return "pass";
  run("pane.split", { direction: "right", mod: "image", props: { file: path.replace(/\\/g, "/") } });
  return "handled";
}
