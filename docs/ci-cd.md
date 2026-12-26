# CI/CD

| Push to | Checks | Deploys to |
|---|---|---|
| `pre-prod` | lint, build, tests | dev: nexus.dev.serwise.co.in |
| `production` | same | prod: nexus.serwise.co.in |

Nothing deploys if a check fails. Pull requests into either branch run the checks only.
Workflow: `.github/workflows/ci-cd.yml`. Each run's summary shows the commit it deployed.

`vercel.json` turns off Vercel's own deploy-on-push, so GitHub Actions is the only automatic
deployer. Set up everything below **before** pushing these files to `pre-prod`, or deploys stop.

## Setup (GitHub repo -> Settings -> Secrets and variables -> Actions)

Secrets:
- `VERCEL_TOKEN` - created in Vercel by `devops-5753` (Account Settings -> Tokens), scoped to the Serwise team
- `DEV_DIRECT_URL` - direct (non-pooled) Neon URL of database `nexus-dev`
- `PROD_DIRECT_URL` - direct (non-pooled) Neon URL of database `nexus`

Variables:
- `VERCEL_ORG_ID` = `team_wFqZaBaghuT2QXrSZnVBdb8L`
- `VERCEL_PROJECT_ID_DEV` = Project ID of `nexus-dev` (Vercel -> project -> Settings -> General)
- `VERCEL_PROJECT_ID_PROD` = `prj_wkcwB4qRX2QX4ZUQRSOi1fPOPEf2`

## Database migrations

- **dev:** pending migrations are applied automatically, after tests and before the deploy.
- **prod:** never automatic. If any are pending, the deploy stops. Take a backup, run
  **Actions -> Migrate production database** on `production`, then re-run the failed job.

Both check the database name first, because dev and prod share a Neon host. The live version keeps
running while a migration applies, so migrations must work with the previous version of the code.

## Rolling back

In Vercel, open the project's Deployments and promote the previous one, or revert the commit and push.
Rolling back code does not undo a migration.
