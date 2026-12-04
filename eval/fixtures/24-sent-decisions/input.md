# Workspace Invites

## Billing

<!-- @comment{"id":"eval-24-d1","anchor":"Invites are billed per seat","text":"How should invites be billed?","author":"Claude","timestamp":"2026-11-18T09:00:00Z","agentInitiated":true,"status":"resolved","decided":{"sentAt":"2026-11-18T10:00:00Z","stakes":"shapes","verdict":"option"},"replies":[{"id":"eval-24-d1r1","text":"Decided: Per seat. Keep the monthly minimum out of it.","author":"PM","timestamp":"2026-11-18T10:00:00Z","agent":false,"verdict":{"option":0,"label":"Per seat"}}]} -->Invites are billed per seat once the invitee accepts. A pending invite costs nothing.

## Revoking

<!-- @comment{"id":"eval-24-d2","anchor":"Admins can revoke an invite","text":"Who may revoke a pending invite?","author":"Claude","timestamp":"2026-11-18T09:00:00Z","agentInitiated":true,"status":"resolved","decided":{"sentAt":"2026-11-18T10:00:00Z","stakes":"minor","verdict":"option"},"replies":[{"id":"eval-24-d2r1","text":"Decided: Admins only","author":"PM","timestamp":"2026-11-18T10:00:00Z","agent":false,"verdict":{"option":1,"label":"Admins only"}}]} -->Admins can revoke an invite at any time before it is accepted.

## Expiry

<!-- @comment{"id":"eval-24-d3","anchor":"An invite expires after 14 days","text":"Should the 14 day expiry stay fixed?","author":"Claude","timestamp":"2026-11-18T09:00:00Z","agentInitiated":true,"decided":{"sentAt":"2026-11-18T10:00:00Z","stakes":"blocks","verdict":"discuss"},"replies":[{"id":"eval-24-d3r1","text":"Discuss: 14 days feels too rigid for enterprise buyers.","author":"PM","timestamp":"2026-11-18T10:00:00Z","agent":false,"verdict":{"discuss":true}},{"id":"eval-24-d3r2","text":"Should workspace admins be able to change the expiry, and within what range?","author":"Claude","timestamp":"2026-11-18T10:30:00Z","agent":true},{"id":"eval-24-d3r3","text":"Yes. Let workspace admins set it anywhere from 3 to 30 days, and keep 14 days as the default. Please update the section.","author":"PM","timestamp":"2026-11-19T09:00:00Z","agent":false}]} -->An invite expires after 14 days. The expiry is the same for every workspace.

## Roles

<!-- @comment{"id":"eval-24-p1","anchor":"New members join as Viewer","text":"What role should a new member get?","author":"Claude","timestamp":"2026-11-19T09:00:00Z","agentInitiated":true,"expectsReply":true,"decision":{"why":"The default role decides how much a mistaken invite can do.","stakes":"shapes","options":[{"label":"Viewer"},{"label":"Editor"}],"suggested":0,"unless":"most invitees are expected to edit on day one"},"replies":[{"id":"eval-24-p1r1","text":"Editor, but only for workspaces under 10 people.","author":"PM","timestamp":"2026-11-19T10:00:00Z","agent":false,"verdict":{"option":1,"label":"Editor"}}]} -->New members join as Viewer and an admin can promote them later.
