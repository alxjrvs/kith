One-line: wraps every Kith bot post so mockups sit in Discord's real chrome rather than Kith's.

```jsx
<DiscordMessage timestamp="Today at 17:00">
  <DiscordEmbed title="Age of Umbra · Session 14" asOf="as of 19:02" … />
  <DiscordButtonRow buttons={[{label:"In",style:"success"},{label:"Out",style:"danger"}]} />
</DiscordMessage>
```

Inside Discord surfaces, use the `--discord-*` tokens exclusively — Kith's slate would read as a broken theme. Kith never edits a post it has already sent; the only rewrite is the one a button click performs on its own message.
