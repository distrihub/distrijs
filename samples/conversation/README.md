# A conversation, drawn

The pieces of `@distri/react-native/conversation` with recorded conversations, in a browser through react-native-web: a channel with threads and questions, a talk with one agent, an agent's transcript, what is said when there is nothing to draw, and Markdown as a document. No hub and no sign-in.

```sh
pnpm install
pnpm --filter "@distri/conversation-sample^..." build
pnpm --filter @distri/conversation-sample dev
```

`?page=channel|direct|transcript|states|markdown` picks one, `&theme=light` the light look. `src/Pages.tsx` uses React Native alone: the on-device Storybook of `samples/react-native-chat` shows the same pages on a phone.
