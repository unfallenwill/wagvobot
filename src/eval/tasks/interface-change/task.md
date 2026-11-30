The `formatLabel` interface has to change. In `src/label.mjs` it currently
takes only the text and returns it unchanged. Give it a second argument,
`style`:

- `"title"` capitalizes the first letter and lowercases the rest;
- `"upper"` uppercases the whole label;
- `"lower"` lowercases the whole label.

Then update all three call sites in `src/pages.mjs`:

- `pageTitle` uses `"title"`;
- `pageHeading` uses `"upper"`;
- `pageFooter` uses `"lower"`.

Do not change the text of any label. Run `npm test`; it must pass.
