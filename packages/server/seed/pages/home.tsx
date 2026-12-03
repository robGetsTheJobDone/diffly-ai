import { OpenUI } from "@diffly/runtime";

export const title = "Home";
export const order = 0;

export default function Home() {
  return (
    <OpenUI
      program={`root = Stack([title, intro])
title = TextContent("Welcome", "large-heavy")
intro = Callout("info", "Build this app by chatting", "Ask the agent to add pages, data, components, or to change this layout and the chat itself. Press z z anytime to open the rescue panel and restore an earlier version.")`}
    />
  );
}
