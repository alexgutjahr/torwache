# torwache privacy policy

Effective 25 August 2026

The controller for the torwache browser extension is:

<address>
  <strong>iconic.one GmbH</strong><br>
  Scanbox #09285, Ehrenbergstr. 16a<br>
  10245 Berlin<br>
  Germany
</address>

Represented by Alexander Gutjahr. Privacy contact:
[privacy@torwache.com](mailto:privacy@torwache.com).

The extension's source code is public in
[the torwache repository](https://github.com/alexgutjahr/torwache). The torwache.com website is a
separate surface with different data practices, described in
[its own privacy policy](https://www.torwache.com/privacy).

<h2 id="extension">The torwache browser extension</h2>

The Chrome Web Store privacy-policy link points to
[this section as published on torwache.com](https://www.torwache.com/privacy#extension). The extension
works locally and does not contain analytics, advertising, user accounts, behavioural tracking, or
remotely hosted code. It loads no remote assets, makes no background network requests, and does not
send blocklist or navigation data to the developer or any third party. Its Website, Source, and
author links open external pages only after you click them; those links use `rel="noreferrer"`.

The use of information received from Chrome APIs adheres to the Chrome Web Store User Data Policy,
including the Limited Use requirements. torwache uses blocklist and navigation information only to
provide its user-facing website-blocking feature. It does not sell or transfer that information,
use it for advertising or credit decisions, or allow people to read it.

### Data the extension handles

- **Your blocklist.** Domain names, enabled state, and subdomain preferences are stored in
  `chrome.storage.local` on your device. They are not synced by torwache.
- **Navigation URLs.** Chrome delivers navigation event URLs to torwache through the
  `webNavigation` permission. torwache immediately reduces each full URL to its hostname; paths,
  queries, fragments, and credentials are not retained across the asynchronous blocklist check.
  The hostname is held in service-worker memory for the current navigation check. When a
  navigation is blocked, that hostname is passed to torwache's internal blocked page. torwache
  never writes navigation history to extension storage or transmits it.
- **Theme preference.** A light or dark theme choice is stored in the extension's local browser
  storage.

torwache does not collect identifiers, page content, form data, authentication information,
advertising data, telemetry, or error reports.

### Permissions

- `storage` stores the blocklist locally.
- `declarativeNetRequest` lets Chrome enforce the local blocking rules.
- `webNavigation` lets torwache catch navigations served from a site's service-worker cache and
  replace Chrome's raw blocking error with its own local page.

torwache has no host permissions, content scripts, or access to page contents. If you allow the
extension in Incognito, the same local blocklist is used there; torwache still does not persist or
transmit navigation history.

### Control and deletion

You can edit or remove every stored blocklist entry from torwache. Removing the extension or clearing
its extension data removes torwache's local data. Chrome controls any browser data outside the
extension's storage.

## Your rights

Where personal data is processed, you may request access (Art. 15 GDPR), rectification (Art. 16),
erasure (Art. 17), restriction (Art. 18), portability (Art. 20), and you may object to processing
based on legitimate interests (Art. 21). Write to
[privacy@torwache.com](mailto:privacy@torwache.com).

You may also complain to a supervisory authority (Art. 77 GDPR). For this controller that is the
Landesbeauftragte für den Datenschutz und für das Recht auf Akteneinsicht Brandenburg.

The extension does not use automated decision-making or profiling.

## Changes and contact

Material policy changes will be published here and noted in the project changelog. General
questions can be raised through the repository's
[GitHub issues](https://github.com/alexgutjahr/torwache/issues). Issues are public, so do not put
anything private in one; use [privacy@torwache.com](mailto:privacy@torwache.com) instead.
