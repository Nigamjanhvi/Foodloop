# FoodLoop GitHub Actions CI and ECR publishing

## Workflow and verified status

The workflow is `.github/workflows/foodloop-ci-ecr.yml`.

| Event | Validation | Image publishing |
|---|---|---|
| Pull request targeting `main` | Dependency installation, frontend/backend build, backend tests, and non-publishing Docker image builds | No |
| Push to `main` | Same validation | Yes, after validation succeeds |

The latest GitHub Actions result reported for this project shows both the application validation job and the Docker build/ECR publishing job succeeded. The workflow checks out the repository, installs locked dependencies with `npm ci --include=optional`, runs `npm run build` and `npm test`, and builds the production Docker images. PostgreSQL-backed integration tests use a PostgreSQL 16 service and run the test files serially to avoid concurrent creation of the database-level `pgcrypto` extension. Pull requests do not publish images or receive AWS OIDC token permission. The workflow does not deploy to EC2.

The workflow uses Node.js 22. On pushes to `main`, it publishes images for `linux/amd64` to the private ECR repositories in AWS account `247558788371`, region `ap-south-1`:

- `foodloop-backend`
- `foodloop-frontend`

Each image is tagged with the full Git commit SHA, for example `<registry>/foodloop-backend:<full-commit-SHA>`. The repositories are immutable, and the workflow checks whether a commit-SHA tag already exists before attempting to publish it again. No particular commit tag or digest is recorded here; use the AWS Console or CLI below to inspect actual published images.

## AWS authentication and repository access

GitHub Actions authenticates using the GitHub OIDC identity provider and the IAM role `foodloop-github-actions-ecr-publish`. GitHub issues a short-lived identity token for the workflow; AWS Security Token Service validates the token against the role trust policy and returns temporary credentials. The workflow does not store or use permanent AWS access keys.

The role ARN is `arn:aws:iam::247558788371:role/foodloop-github-actions-ecr-publish`; the workflow receives it through the repository variable `AWS_ROLE_ARN`. The role's trust is restricted to this repository's `main` branch. Its inline ECR policy grants `ecr:GetAuthorizationToken` for authentication and `ecr:DescribeImages`, `ecr:BatchCheckLayerAvailability`, `ecr:BatchGetImage`, `ecr:InitiateLayerUpload`, `ecr:UploadLayerPart`, `ecr:CompleteLayerUpload`, and `ecr:PutImage` only on:

- `arn:aws:ecr:ap-south-1:247558788371:repository/foodloop-backend`
- `arn:aws:ecr:ap-south-1:247558788371:repository/foodloop-frontend`

It has no EC2 deployment, IAM administration, Terraform, repository administration, or image deletion permissions. The separate `foodloop-ec2-role` is used by EC2 to pull images and is not used by GitHub Actions. Third-party workflow actions are pinned to full commit SHAs; review those pins through normal dependency maintenance.

ECR repositories are private so images are available only to AWS principals authorized by IAM. This keeps application artifacts out of a public registry and lets GitHub Actions publish and EC2 pull using separate, narrowly scoped roles.

## Find and verify published images

In the AWS Console, select account `247558788371` and region `ap-south-1`, then open **Elastic Container Registry → Private registry → Repositories**. Select `foodloop-backend` or `foodloop-frontend` to view image tags, digests, and push timestamps.

To inspect tags, digests, and push times from PowerShell with an AWS identity authorized to describe these repositories:

```powershell
aws ecr describe-images `
  --repository-name foodloop-backend `
  --region ap-south-1 `
  --query "sort_by(imageDetails,&imagePushedAt)[].{Tags:imageTags,Digest:imageDigest,PushedAt:imagePushedAt}" `
  --output table

aws ecr describe-images `
  --repository-name foodloop-frontend `
  --region ap-south-1 `
  --query "sort_by(imageDetails,&imagePushedAt)[].{Tags:imageTags,Digest:imageDigest,PushedAt:imagePushedAt}" `
  --output table
```

Compare an image tag to the full commit SHA shown in the corresponding successful GitHub Actions run. `imagePushedAt` is the registry timestamp; it is not a deployment timestamp. ECR publication alone does not mean EC2 is running that image.

## Remaining work

- Automated deployment from GitHub Actions to EC2 is not implemented. The workflow only builds and publishes images.
- Production health and application workflows still require independent verification on EC2.
- Prometheus, Grafana, and alerting/monitoring are not implemented.
- Keep recording actual run results, commit SHAs, image digests, and timestamps when collecting deployment evidence; do not infer them from this guide.

See the [production deployment runbook](README.md) for the current EC2 operating procedures and limitations.
