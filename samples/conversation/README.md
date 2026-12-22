# A conversation, drawn

The pieces of `@distri/react-native/conversation` with recorded conversations, in a browser through react-native-web: a channel with threads and questions, a talk with one agent, an agent's transcript, what is said when there is nothing to draw, and Markdown as a document. No hub and no sign-in.

```sh
pnpm install
pnpm --filter "@distri/conversation-sample^..." build
pnpm --filter @distri/conversation-sample dev
```

`?page=channel|direct|transcript|states|markdown` picks one, `&theme=light` the light look. `src/Pages.tsx` uses React Native alone: the on-device Storybook of `samples/react-native-chat` shows the same pages on a phone.

## Checking the sample

After building the dependencies above, run these commands from the repository root.

```sh
pnpm --filter @distri/conversation-sample exec playwright-core install chromium-headless-shell
pnpm --filter @distri/conversation-sample smoke
```

The smoke test builds the app and opens each page in Chromium at 1280 and 390 pixels. It sends local messages and thread replies, restores and answers questions, opens tool output and interrupts a build while its background reviewer continues. Reloading the sample restores the recorded conversation. Set `CONVERSATION_EVIDENCE` to a directory to save screenshots.

On Linux, `pnpm --filter @distri/conversation-sample screens` also compares the fixed component scenes against the reference images. Other operating systems can render fonts differently.
