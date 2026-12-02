# Financial reporting standard (all associations)

This is Ed's standard of 12/2/2026. It is permanent and applies to routine management financial reports: statements, budgets, management reports and bank reconciliation workpapers, in both PDF and Excel. It binds every teammate who prepares or sends one, human or AI.

The aim is management financial reports, not audit findings or regulatory filings.

## Status

- DRAFT is the only status designation while a report is not final.
- A final report carries no designation.
- The status comes from the report's own state: its period is closed or its budget is adopted. It never comes from a per-association setting.
- Do not use "preliminary", "unaudited", "subject to completion of reconciliations, close or month-end review", "period not closed" or "not approved". Do not add redundant disclaimers.

## Attribution

Every client-facing page, header, footer and Excel sheet carries these two lines:

    Prepared by Kat Reed | Accounting Manager
    Bedrock Association Management | trustEd

Technical provenance belongs only in the internal audit records: which AI teammate or engineering session prepared or compiled what.

## Content

Client-facing reports focus on:
- financial results;
- meaningful variances, with their business explanations;
- projections;
- the reserve position;
- verified material financial issues, significant risks, and matters requiring board action.

Write so the reports are factual, objective, concise and professional:
- Distinguish verified facts from assumptions and unresolved questions.
- Label an assumption as an assumption, plainly. For example: "Assumption: not supported by an executed agreement."
- Call a budget by its name, for example "2026 Budget". Do not comment on whether evidence of its approval was found.

Keep these out of client-facing reports and in the internal workpapers instead:
- routine accounting investigations;
- missing or unlocated documentation (not locating a document does not establish that something did not occur);
- internal control matters;
- conversion mechanics;
- system issues and tie-outs;
- cleanup lists.

Unresolved concerns go to Ed through Amanda or Kat for review. They are not added to a client report automatically.

## Enforcement in code

- `lib/statements/status.js` holds:
  - the status: DRAFT, or none when final;
  - the banned-phrase scan, which covers status disclaimers, missing-documentation language, internal-control, conversion and system commentary, and engineering attribution.
- `lib/statements/attribution.js` holds the attribution lines.
- `lib/statements/budget_package_check.js`:
  - `checkBudgetPackage` checks that a budget summary agrees with its detail;
  - `checkReportText` runs the scan on a rendered report.
- The statement renderer prints tie-outs and prior-system carryforwards only in the web review. A tie-out that FAILS still prints.
- Tests: `tests/test_reporting_standard.js`, `tests/test_report_attribution.js` and `tests/test_budget_package_check.js`.

Internal accounting controls, close requirements and audit records are unchanged by this standard.
