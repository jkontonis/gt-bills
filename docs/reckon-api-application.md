# Reckon API application: what to submit

Reckon's API is free to use, but each integration has to be approved first. Reckon then emails the keys this app
needs. Approval time is not published, so send this first.

**Where:** developer.reckon.com → *Get Started* → *application form*. One form per Reckon product; choose
**Reckon Accounts Hosted**.

**Send it from a gtchickens.com mailbox.** Reckon's form says it does not accept Gmail, Outlook.com, Hotmail or
other non-business addresses.

## Answers to paste

| Question | Answer |
| --- | --- |
| Are you an existing Reckon Developer Partner? | No |
| First name / Last name | *(yours)* |
| Business legal name | G&T Chickens Pty Ltd |
| Business trading name | G&T Chickens |
| Business address | *(registered business address)* |
| Email address | *(your gtchickens.com address)* |
| Website | *(the company website)* |
| Reckon API product | Reckon Accounts Hosted |
| Overview of the product | Internal tool for our own business only (not for resale). Staff upload supplier invoices (PDF, scan or photo); the tool reads the supplier, invoice number, dates, line items and GST; a staff member checks each one on screen; approved invoices are created as Bills (and supplier credit notes as Bill Credits) in our own Reckon Accounts Hosted company file. |
| Who is the app for? | Our own accounts staff (food manufacturing / wholesale). Single company file. |
| What type of data do you wish to integrate/share with Reckon products? | Write: Bills and Bill Credits (supplier invoices and credit notes); occasionally a new Supplier. Read: Suppliers, Chart of Accounts, Tax Codes, Items, Classes, and existing Bills (to check for duplicates). |
| Pre-existing data connections | None |
| Deployment model | Cloud (web application; server-to-server calls to the Reckon API) |
| Existing Reckon Accounts Hosted account | *(your Hosted **User ID**, the number that looks like 1234567-1, not your username)* |
| OAuth 2.0 redirect / callback URLs | `https://bills.gtchickens.com/api/reckon/callback` and `http://localhost:3000/api/reckon/callback` |
| OAuth flow | Authorization Code (the default), scopes `openid read write offline_access` |

If you would rather host the app at a different address than `bills.gtchickens.com`, change the first callback URL to
match before you submit. It can be changed later by asking Reckon support, but it must match exactly.

## One thing to ask Reckon in the same application

Reckon's developer programme is written for software companies selling add-ons to many customers. This app is the
other kind: one business connecting to its own company file. The overview answer above says so plainly, which is the
right way to apply. Add this sentence to the overview (or send it as a support ticket under *Reckon API* straight
after applying) so the answer is on record:

> This integration is for our own company file only and will not be offered to anyone else. Please confirm that this
> use is permitted under the Reckon API terms.

We could not read Reckon's API terms page from here (it refuses automated readers), so this has not been checked
against the wording. Read https://www.reckon.com/au/terms/api/ yourself before you rely on it. If Reckon says no, the
fallback is a paid add-on such as Billsy, or importing bills by file (see SETUP.md, "If Reckon says no").

## What Reckon sends back

1. **Client ID** and **Client Secret** (by email).
2. An invitation to the **developer portal**. Your **subscription key** is under *Profile* there (use the primary key).

Do not expect a separate practice account. The answer above gives your existing Hosted account, and Reckon's form
says that it then marks that account as a free Dev account for building and testing; it only creates a new Dev
account when that question is answered No. Either way, the app is pointed at the real G&T company file, so the first
test is one small bill sent with care (SETUP.md, "The first live test").

Keep these somewhere safe. They go into the app's hosting settings (see SETUP.md), never into chat or email.

## While you wait: prepare the company file

These are Reckon's own requirements for any API integration:

1. In Reckon Accounts Hosted, open the company file as Admin → *Company* → *Users* → *Set Up Users and Roles* →
   add a user just for this app (for example `GT Bills API`), give it the **Full Access** role and a password.
   Name and password are case-sensitive; keep both to 20 characters or fewer.
2. Nobody should ever log in to Reckon as that user. It is for the app only.
3. The company file must be in **multi-user mode** whenever the app sends bills (*File* → *Switch to Multi-user Mode*).
4. Note the company file's full path (press **Ctrl+1** inside Reckon; it looks like `Q:\Your Company.QBW`). The app
   can also list your files for you once it is connected.
5. Recommended by Reckon: do not set a default tax code on suppliers. Reckon ignores a bill line's GST amount when
   the supplier (or the expense account) has a default tax code, which can put a bill a cent or two out.
