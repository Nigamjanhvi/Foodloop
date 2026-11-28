# FoodLoop GitHub Actions CI and ECR publishing

## Workflow behavior

The workflow is `.github/workflows/foodloop-ci-ecr.yml`. It uses the repository's `main` default branch and performs these steps:

| Event | Validation | Publish images |
|---|---|---|
| Pull request targeting `main` | `npm ci`, `npm run build`, `npm test`, and non-publishing builds of both production Docker images | No |
| Push to `main` | Same checks | Yes, after validation passes |

The validation job uses Node.js 22, matching the Node.js version in the application Dockerfiles. The root `npm run build` builds the frontend and backend workspaces. The existing root `npm test` runs the backend Node test suite. Docker builds use the root context and production Dockerfiles but do not publish on pull requests. Pull requests do not receive `id-token: write`, assume an AWS role, or publish images. The workflow does not deploy to EC2.

The publishing job builds the backend from `backend/Dockerfile` and the production frontend from `frontend/Dockerfile.prod`, using the repository root as the build context and `linux/amd64` for the current EC2 architecture. It publishes to the existing repositories in `ap-south-1`:

- `247558788371.dkr.ecr.ap-south-1.amazonaws.com/foodloop-backend:<full-commit-SHA>`
- `247558788371.dkr.ecr.ap-south-1.amazonaws.com/foodloop-frontend:<full-commit-SHA>`

ECR currently reports both repositories as immutable, scan-on-push, and AES-256 encrypted. The workflow checks for an existing full-SHA tag before building each image so reruns do not try to overwrite an immutable tag. A partial first publish can therefore be completed by rerunning the workflow.

Third-party actions are pinned to full commit SHAs, with release versions noted in comments. Review and update these pins through normal dependency maintenance.

## Verified readiness

GitHub repository metadata and read-only AWS checks on 2026-11-29 confirmed:

- Repository: `Nigamjanhvi/Foodloop`, default branch `main`.
- GitHub owner ID: `148988628`; repository ID: `1453072517`; repository creation time: `2026-11-10T18:59:44Z`.
- AWS account `247558788371`, region `ap-south-1`.
- ECR repositories `foodloop-frontend` and `foodloop-backend` exist with the settings listed above.
- No IAM OIDC identity provider for GitHub Actions is present.
- The target role `foodloop-github-actions-ecr-publish` is absent. The only matching FoodLoop role found was `foodloop-ec2-role`; it is the EC2 image-pull role and must not be reused.

Because GitHub created this repository after 2026-07-15, its default OIDC `sub` format includes immutable owner and repository IDs. For a `push` to `main` with no GitHub custom subject template, the exact default subject is:

```text
repo:Nigamjanhvi@148988628/Foodloop@1453072517:ref:refs/heads/main
```

The GitHub OIDC customization endpoint was not available to the read-only repository connection, so a custom subject template could not be ruled out and an issued token's claim was not directly captured. The trust policy below uses GitHub's verified immutable default. A customized `sub` would fail closed and must be checked in GitHub Actions OIDC settings before role creation. GitHub documents this immutable subject format for repositories created after 2026-07-15. [GitHub OIDC subject reference](https://docs.github.com/en/actions/reference/security/oidc)

The workflow's `ap-south-1` region, account `247558788371`, main-only publish condition, and `vars.AWS_ROLE_ARN` input match the proposed role and repositories. The workflow grants `id-token: write` only to its publish job; pull requests have no AWS token permission. No AWS IAM or ECR resources were changed for this setup.

### Step 3 preflight outcome (2026-11-29)

The GitHub repository metadata reconfirmed the owner/name, IDs, creation date, and `main` default branch. Since the repository was created after the immutable-subject rollout, the default subject shown above is the expected main-branch subject. However, the available GitHub connection cannot read the repository's OIDC subject customization endpoint, and no issued token was available. Per the Step 3 safety instruction, AWS resource creation stopped before creating the provider or role. Check the repository's OIDC subject customization setting and confirm the actual `sub` equals the documented default before retrying.

AWS preflight confirmed the account, the two existing ECR repository ARNs, no GitHub OIDC provider, and no role named `foodloop-github-actions-ecr-publish`. No AWS resources or policies were created or changed.

## AWS setup required before image publishing

The following AWS changes are proposed only; they have **not** been made. They require approval before execution.

1. Create this IAM OpenID Connect provider:

   ```text
   Provider URL: https://token.actions.githubusercontent.com
   Client ID / audience: sts.amazonaws.com
   Provider ARN: arn:aws:iam::247558788371:oidc-provider/token.actions.githubusercontent.com
   ```

2. Create role `foodloop-github-actions-ecr-publish` with ARN `arn:aws:iam::247558788371:role/foodloop-github-actions-ecr-publish` and this trust policy. It trusts only the exact repository subject for pushes to `main`:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Effect": "Allow",
         "Principal": {
           "Federated": "arn:aws:iam::247558788371:oidc-provider/token.actions.githubusercontent.com"
         },
         "Action": "sts:AssumeRoleWithWebIdentity",
         "Condition": {
           "StringEquals": {
             "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
             "token.actions.githubusercontent.com:sub": "repo:Nigamjanhvi@148988628/Foodloop@1453072517:ref:refs/heads/main"
           }
         }
       }
     ]
   }
   ```

3. Attach inline policy `foodloop-github-actions-ecr-publish-policy` to this role:

   ```text
   arn:aws:ecr:ap-south-1:247558788371:repository/foodloop-backend
   arn:aws:ecr:ap-south-1:247558788371:repository/foodloop-frontend
   ```

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Sid": "ECRAuthentication",
         "Effect": "Allow",
         "Action": "ecr:GetAuthorizationToken",
         "Resource": "*"
       },
       {
         "Sid": "PublishOnlyFoodLoopImages",
         "Effect": "Allow",
         "Action": [
           "ecr:DescribeImages",
           "ecr:BatchCheckLayerAvailability",
           "ecr:BatchGetImage",
           "ecr:InitiateLayerUpload",
           "ecr:UploadLayerPart",
           "ecr:CompleteLayerUpload",
           "ecr:PutImage"
         ],
         "Resource": [
           "arn:aws:ecr:ap-south-1:247558788371:repository/foodloop-backend",
           "arn:aws:ecr:ap-south-1:247558788371:repository/foodloop-frontend"
         ]
       }
     ]
   }
   ```

Do not grant EC2, IAM, Terraform, ECR repository administration, or image deletion permissions to this role. Keep the EC2 pull role separate.

The ECR actions above cover the workflow's existing-tag check and Docker image push; the AWS ECR guide documents the push API permissions and repository-scoped ARNs. [AWS ECR push permissions](https://docs.aws.amazon.com/AmazonECR/latest/userguide/image-push-iam.html)

## GitHub configuration required

In the repository's **Settings → Secrets and variables → Actions → Variables**, add:

| Variable | Value |
|---|---|
| `AWS_ROLE_ARN` | `arn:aws:iam::247558788371:role/foodloop-github-actions-ecr-publish` |

This ARN is configuration, not a credential, so it belongs in a repository variable rather than a secret. No AWS access key ID or secret access key is required or used. GitHub Actions must be enabled for the repository. Confirm the workflow permissions and branch protections in GitHub; the GitHub CLI was unavailable in the inspected environment, so those repository settings and existing variables/secrets were not inspected. Secret values were not accessed.

## Current status and first run

- **Validation workflow:** prepared. It can run on a pull request after the workflow is pushed to GitHub.
- **ECR publishing:** blocked pending approval and creation of the AWS OIDC provider/role, confirmation that no custom GitHub OIDC subject template overrides the verified immutable default, and setting `AWS_ROLE_ARN` in GitHub.
- **Full pipeline test:** not yet run. After setup, open a pull request to `main` to verify validation. A push to `main` publishes both images after the checks pass; it does not update the production EC2 host.

Do not add long-lived AWS credentials to GitHub secrets, workflow files, or repository files.
