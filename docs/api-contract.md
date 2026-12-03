# API contract in plain words

This explains `packages/contracts/openapi.yaml`, which is the source of truth. If the two ever differ, the YAML wins and this page has a bug.

## Rules that apply everywhere

- All addresses start with `/api/v1`.
- Lengths are whole millimetres. Screens convert them to cm or inches.
- Times are UTC. Due dates are plain dates.
- Requests are JSON only. **No endpoint accepts a photo, and the server has nowhere to store one.**
- Errors share one format with a stable `code`, listed in `packages/contracts/error-codes.json`. The app turns the code into English or Kiswahili.
- "Audited" means the action writes a row to the audit log, which cannot be edited.
- Unknown fields are refused, so a mistake cannot slip extra data into the server. Rules files are checked against their own schema, which holds numbers and short notes only.
- When a rate limit is reached, the reply says how many seconds to wait.

## Who can do what

| Who | How they identify | What they can reach |
|---|---|---|
| Client | A client code such as `AB1001`, with no account | Check the code, send a profile, ask for a copy or deletion of their data |
| Tailor | Email and password, after an admin approves them | Their own clients, profiles, orders and sheets only |
| Admin | Email and password | Accounts, settings, audit, rules, study enrolment and exports. Can see all clients |
| Measurer | Email and password | Their own tape readings only. Never system values, and never the other measurer's readings |

## Open to everyone

| Endpoint | What it does |
|---|---|
| `GET /health` | Says the API is running |
| `GET /ready` | Says the API can also reach the database |
| `GET /settings/public` | Tells the app whether study mode is on, the consent version, the oldest allowed app version and the current rules version |
| `GET /rules/current` | Gives the phone the current measurement rules. Until the owner freezes a version, these are clearly marked `draft` |
| `GET /rules/{version}` | Gives one specific version of the rules |
| `GET /client-codes/{code}` | Checks a client code. Returns the tailor's business name and any height the tailor entered. Limited to 10 tries a minute and 100 a day, so codes cannot be guessed |
| `GET /tailors` | Lists active tailors who chose to be listed, with search, area, specialty and paging. Shows only the business name, area, specialties, short description and, if the tailor chose it, phone. Never an email, a user id or anything about clients. Limited to 60 requests a minute |
| `POST /tailors/{listing_id}/codes` | **Get code.** Creates a new client with a new code under that tailor at once, with no approval. Takes no name or phone. Answers 404 if the tailor is not listed or not active. Limited to 10 an hour and 30 a day from one address. Audited |

The tailor directory (D27) is behind the web switch `VITE_FEATURE_DIRECTORY` and the server setting `DIRECTORY_ENABLED`, both off in production until the client flow runs on the real API and the cleanup job exists. With the setting off, `GET /tailors`, `POST /tailors/{listing_id}/codes` and any `directory_*` field in `PATCH /me` answer 404 `not_found`. Tailors opt in through `PATCH /me` (`directory_listed`, off by default; `directory_show_phone`, `directory_specialties`, `directory_description`). Each client carries a `source` of `tailor` or `directory`.

## Client sending and controlling data

| Endpoint | What it does |
|---|---|
| `POST /profiles` | Sends a saved profile from the phone: numbers, body outlines as number lists, consent and capture details. Sending the same one twice is safe. The phone's secret for the code goes in a header: the first accepted upload claims a code that holds no profiles, and later ones need the same secret. A code that holds profiles can be claimed only by an exact replay of a stored body (D45). A deleted profile cannot come back. If the server already holds the same or a higher version number, the profile is kept as a conflict for the tailor to resolve. Audited |
| `POST /profiles/manual` | Sends measurements a client keyed in by hand instead of the camera (D58): the nine sites, any blank but height, with details and consent. Same secret, replay, version and conflict rules as `POST /profiles`. Stored as `client_entry`, every entered site flagged check (`self_reported`), a blank one fail (`not_entered`). Never study data: a code enrolled in the study is refused. Audited |
| `POST /deletion-requests` | Asks to delete a client's data or withdraw consent. The phone proves ownership with its secret for the code (D45). On an unclaimed code with no profiles it replies done, and nothing changes. Unused profiles go first. A profile used by an order stays until 30 days after that order is collected (D10). Audited |
| `POST /data-requests/access` | Gives the client a copy of their stored data, with the same secret. Audited |

## Signing in

| Endpoint | What it does |
|---|---|
| `POST /auth/register` | A tailor registers. The account waits for admin approval. Audited |
| `POST /auth/login` | Signs in and returns a token that expires. Repeated failures lock the account for a while. Audited |
| `POST /auth/logout` | Signs out. Audited |
| `GET /me` | Reads the signed-in user |
| `PATCH /me` | Changes business details, language or units. Audited |
| `POST /me/password` | Changes the password and signs out other sessions. Audited |

## Tailor: clients and profiles

| Endpoint | What it does |
|---|---|
| `GET /clients` | Lists clients with search, sort and filters (new captures, flags, no profiles) |
| `POST /clients` | Creates a client and issues a new code with a link to send over WhatsApp. A display name is optional. Audited |
| `GET /me/directory-clients` | The signed-in tailor's clients who got their code from the directory, so they can spot and remove abuse. `unused_total` counts the ones the next endpoint would remove |
| `POST /me/directory-clients/remove-unused` | Removes that tailor's directory clients with no profile, no orders and no participant. Audited with the count only |
| `GET /clients/{client_id}` | Reads one client |
| `PATCH /clients/{client_id}` | Changes the display name or height. Audited |
| `DELETE /clients/{client_id}` | Marks the client for deletion at once, and a nightly job removes the rows. Refused while active orders exist (`client_has_orders`), and for collected orders or a study participant (`client_records_retained`), which leave only through the retention job. Audited |
| `POST /clients/{client_id}/rotate-code` | Replaces a code, and the old one stops working. Audited |
| `GET /clients/{client_id}/claim` | Shows a tailor whether a phone holds the code, and what was done under each claim: profiles, withdrawals and deletion requests, including any that wiped the name and height (D45). |
| `POST /clients/{client_id}/claim/free` | Frees the code so a client on a new phone can claim it. The next phone can read and delete only what it uploads itself. Nothing stored changes. |
| `POST /clients/{client_id}/claim/review` | On a freed code, does only what the tailor names: supersede profiles, clear withdrawals, close deletion requests. Never automatic. |
| `GET /clients/{client_id}/profiles` | Lists a client's profiles, newest first |
| `POST /clients/{client_id}/profiles/manual` | The tailor stores measurements taken by hand (D58) as the client's newest profile, `tailor_entry`, entered sites pass and blank ones fail. The tailor must confirm the client agreed; that is kept as a consent with source `tailor`. Refused for a study participant or a withdrawn client. Audited |
| `GET /profiles/{profile_id}` | Reads one full profile. Every view is audited |
| `GET /conflicts` | Lists cases where a phone sent a different version from the one stored, showing both |
| `POST /conflicts/{conflict_id}/resolve` | The tailor picks which version to keep. Audited |

## Tailor: orders and sheets

| Endpoint | What it does |
|---|---|
| `GET /orders` | The order queue, by status or due date |
| `POST /orders` | Creates an order from a profile. Finished size = body + ease. A flagged row must be confirmed, and a failed row is either left for the fitting or overridden with a reason. Audited |
| `GET /orders/{order_id}` | Reads one order |
| `PATCH /orders/{order_id}` | Changes status, due date, notes or items. Overriding a measurement needs a reason. Audited |
| `DELETE /orders/{order_id}` | Deletes an order that is still new. Audited |
| `GET /ease-suggestions` | Suggests ease per site from the tailor's history, then their presets, then a default table, and says which was used |
| `GET /me/ease-presets` | Reads the tailor's saved ease values |
| `PUT /me/ease-presets` | Replaces the tailor's saved ease values. Audited |
| `POST /orders/{order_id}/sheets` | Creates a PDF and PNG specification sheet. The client's name is left off unless asked for. Audited |
| `GET /files/sheets/{sheet_file}` | Downloads a sheet through a signed link that lasts 10 minutes. Apart from the admin's CSV exports, these generated sheets are the only files the API serves |
| `POST /sheets/{sheet_id}/shares` | Records that a sheet was shared and how. Audited |

## Audit

| Endpoint | What it does |
|---|---|
| `GET /audit` | Reads the log. Tailors and measurers see only their own actions, and the admin sees everything |
| `GET /admin/audit.csv` | The admin exports the log. Audited |

## Admin

| Endpoint | What it does |
|---|---|
| `GET /admin/accounts` | Lists accounts by status |
| `POST /admin/accounts/{user_id}/approve` | Approves an account. Audited |
| `POST /admin/accounts/{user_id}/reject` | Rejects an account with a reason. Audited |
| `POST /admin/accounts/{user_id}/disable` | Disables an account. Audited |
| `POST /admin/accounts/{user_id}/enable` | Re-enables an account. Audited |
| `POST /admin/measurers` | Creates a measurer account. Audited |
| `GET /admin/settings` | Reads retention periods, study mode, current rules and approvals. It also lists which approvals are missing and the earliest date collection may start |
| `PUT /admin/settings` | Changes those settings. Audited |
| `GET /admin/deletion-requests` | Shows the status of client deletion requests |
| `POST /admin/deletion-requests/{request_id}/honour` | The admin carries out a deletion request the phone could not prove, such as one held on a freed code. It covers every claim round of the code. Profiles an open order still uses wait until 30 days after collection. Audited |
| `GET /admin/capture-stats` | Counts stored capture sessions per capture mode, camera and guidance mode, with how many finished within three attempts (NFR-07). Counts only; nothing identifies a client |
| `GET /admin/rules` | Lists rules versions and which are frozen |
| `POST /admin/rules` | Registers a new draft rules file. Audited |
| `POST /admin/rules/{version}/freeze` | Freezes a rules version permanently. **Only the owner decides this**, and the code never does it alone. Audited |
| `POST /admin/rederive` | Recalculates a study cohort's profiles under a rules version, into a separate table. Original results never change. Audited |

## Study

| Endpoint | What it does |
|---|---|
| `GET /study/participants` | Lists participants and how complete their data is |
| `POST /study/participants` | Enrols a participant. **On the live server this is refused until the ethics, research licence and data protection approvals are recorded.** Audited |
| `PATCH /study/participants/{participant_id}` | Changes a participant's details. The cohort cannot change once tape readings exist. Audited |
| `POST /study/participants/{participant_id}/withdraw` | Records a withdrawal given on paper or in person. The participant's rows stay but leave every export and get no new readings (D44 default). Cannot be undone. Audited |
| `POST /study/reference-readings` | A measurer saves one set of nine tape readings, which then locks. Blocked on the live server until approvals exist, as above. Audited |
| `GET /study/reference-readings/mine` | A measurer sees their own readings only |
| `GET /admin/study/reference-readings` | The admin reads one participant's readings, with any corrections |
| `POST /admin/study/reference-readings/{ref_id}/corrections` | The admin corrects a typo with a reason. The original reading stays on record. Audited |
| `GET /study/export/captures.csv` | The admin exports capture results for analysis. Audited |
| `GET /study/export/reference.csv` | The admin exports tape readings for analysis. Audited |

## What a profile contains

- **Consent:** version, language, what was agreed, and when.
- **Details:** height entered, sex, clothing fit, and whether the code was verified.
- **Capture record:** device, camera, guidance mode (voice or visual), which arm was free, check results and scale values.
- **Pose points:** 33 body points for each view, as coordinates.
- **Marker:** the corners of the sheet's marker in each view.
- **Body outlines:** 101 width or depth numbers from head to foot in each view. These are numbers, not pictures, and they let the server recalculate after calibration.
- **Nine measurements:** stature, shoulder, chest, waist, hip, sleeve, outside leg, inside leg and neck, each with a pass, check or fail flag and the reasons. A failed site has no value, rather than a guess.

## Left out on purpose

- **Shared business codes.** Every Get code tap makes its own per-client code (D27).
- **Client accounts, emails and phone numbers.** Clients stay pseudonymous.
- **Any upload endpoint.**
