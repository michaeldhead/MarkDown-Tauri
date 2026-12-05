# Relative image fixture

Inline, relative to this file:

![Sign in page](screenshots/clerk/clerk-01a-sign-in-email.png)

With `./`, `../`, percent-encoding, a query and a hash:

![Second sign in](./screenshots/x/../clerk/sign%20in%20(2).png?v=2#top)

Reference-style:

![Sign in again][signin]

[signin]: screenshots/clerk/clerk-01a-sign-in-email.png

Missing file:

![Missing shot](screenshots/clerk/missing.png)

Outside the document folder:

![Outside](../outside.png)

Remote images are left alone:

![Remote](https://example.com/logo.png)
