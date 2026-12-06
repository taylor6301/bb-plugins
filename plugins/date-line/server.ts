// bb-plugin-date-line backend. bb requires a server entry; this mod needs no
// server behaviour, so it only logs that it loaded.
import type { BbPluginApi } from "@get-bb/plugin-sdk";

export default function plugin(bb: BbPluginApi) {
  bb.log.info("loaded");
}
