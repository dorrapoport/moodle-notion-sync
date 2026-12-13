# Moodle → Notion Sync

A Chrome extension that copies your upcoming Moodle deadlines into a Notion database of your choice.

## Setup (about 5 minutes)

1. **Create a Notion integration.** Go to https://www.notion.so/profile/integrations, click "New integration", choose "Internal", and copy the secret.
2. **Give it access to your page.** Open your Notion page, click ••• in the top right, choose Connections, and add your integration.
3. **Load the extension.** Open `chrome://extensions`, turn on Developer mode, click "Load unpacked", and pick this folder.
4. **Fill in Settings.** The extension opens on its Settings tab. Enter your Moodle URL, the Notion secret, and the link to your Notion page or database. If the page holds several databases, also enter the name of the one to use; otherwise the first one is used. Changes save as you type.
5. **Click "Test Connection"** and allow access to your Moodle site when Chrome asks. Then click "Sync Now" on the Sync tab.

## What your Notion database needs

- **Required:** a title column, a date column, and a text column. The text column gets the Moodle link and the course name, plus a small marker the extension uses to recognise its own rows. Without it, rows are added again on every sync.
- **Optional:** a multi-select column (gets the course short name) and a checkbox column (left unticked on new rows, ticked when you submit the assignment in Moodle).

Columns are found by type. If there are several of a type, one named "due", "notes" or "tags" is preferred. Any other column, such as a formula, is never touched.

## How it works

- It reads the same list as Moodle's Timeline block, using your logged-in Moodle session.
- Tasks of one course that are due on the same day share one row.
- Changed deadlines or names in Moodle update the existing row. Ticking a row done in Notion sticks.
- When you submit an assignment in Moodle, the next sync ticks its row. If several tasks share the row, it is ticked once all of them are submitted. This covers Moodle assignments only, not quizzes or plain files, and only assignments that were synced before you submitted them.
- Rows you delete in Notion are not re-created. If you clear the whole table, everything is re-created on the next sync. To bring back rows you deleted earlier, use "Re-Add All" in Settings.

## Limit a course to the coming days

Some courses publish every task for the whole semester in advance. In Settings, tap the course and enter a number of days, for example 7. Only that course's tasks due within that window are synced. Courses left empty sync everything. Hidden tasks appear in Notion on their own once they enter the window.

## Track work that has no deadline

Some courses post exercise sheets as plain files with no due date, so they never reach Moodle's Timeline. In Settings, tap the course and type how those items' names start, for example `Homework`. The extension reads the course page and lists exactly which items it will add.

- **Matching.** Items match by the start of their name, ignoring upper and lower case, so "Solution to Homework 1" does not match "Homework". If solutions share the same start, for example "Homework 1 - Solution", put `Solution` under "But skip names containing". Several words can be separated by commas.
- **One at a time.** The matching items form a queue, in the order they appear on the course page. Only one is in Notion at a time.
- **Deadline.** You pick the weekday ("Due on"). Each item is due on that day at 23:59, and the next one is added the day after. The first item is due on the coming occurrence of that weekday, pushed a week if that is less than 3 days away.
- **Pace.** "One exercise" sets how often a new one comes: every week, or every 2, 3 or 4 weeks.
- **Postponing.** Under "Postpone", pick an exercise and by how many weeks, for example Homework 7 by 1 week because its material is taught in week 8. Its date moves, and everything after it moves too. You can set this ahead of time, and "no delay" undoes it.
- **Late uploads.** It works the same whether everything was uploaded in advance or arrives week by week. A newly uploaded item joins the end of the queue, and is added right away if nothing else is pending.
- **Starting point.** "Start with" chooses which item comes first, for example the third if you already did the first two. Items marked as done in Moodle are skipped.
- **Changing the rule.** Changing the text, the skipped words, the starting item or the weekday rebuilds the queue. Rows already in Notion stay, with their dates.

Settings lists the courses you starred in Moodle first; the rest are under "Other courses". If a course is missing, open its page in Moodle once and it is added to the list.

## When it syncs

- Whenever you open a Moodle page, at most once every 30 minutes.
- On a schedule you pick on the Sync tab (every 1 to 12 hours, default 3), if a Moodle tab is open.
- When you click "Sync Now". If no Moodle tab is open, one opens briefly in the background.

If you're logged out of Moodle, the sync reports an error. Log in and sync again.

## Privacy

- The extension's code contains no accounts, addresses or secrets. Everything is entered by you in Settings.
- Your Moodle address, Notion secret, Notion link and per-course rules are saved in Chrome's extension storage. If Chrome sync is on, Chrome copies them to your other signed-in devices.
- Course names, item names and the list of upcoming tasks are kept on this computer only.
- Data is sent to two places only: your Moodle site, using the session you are already logged in with, and `api.notion.com`, using your secret. No Moodle password is read or stored.
- It can read pages on one site only: the Moodle address you entered, and only after you allow it in Chrome's prompt.

## License

MIT. See [LICENSE](LICENSE).
