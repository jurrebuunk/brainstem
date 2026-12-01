# Production: hgd1

Brainstem's own deployment at **https://brainstem.buunk.org**, on the hgd1
k3s cluster. It is reachable over WARP only and uses Keycloak to sign in.
Flux applies this folder from `main` and adds the platform's `components/`
(pointer: `apps/brainstem.yaml` in
[hgd1-k8s](https://github.com/jurrebuunk/hgd1-k8s)). The rest of this repo
is the product; Flux never fetches it.

| File | What |
| --- | --- |
| `release.yaml` | HelmRelease of the published chart (`oci://ghcr.io/jurrebuunk/charts/brainstem`), cluster mode |
| `database.yaml` | `brainstem-db`, a CloudNativePG cluster with 2 instances, backed up to S3 by `components/postgres` |
| `oidc.sops.yaml` | The Keycloak client secret (`brainstem-oidc`), the same value as `platform/keycloak-realm/client-brainstem.sops.yaml` in hgd1-k8s |
| `networkpolicy.yaml` | Ingress only from the namespace, internal Traefik, CNPG and monitoring |

## How it runs

- **Sign-in:** Keycloak only (`localLogin: false`). The client is `brainstem`
  in realm `hgd1`. Its client roles map to Brainstem roles:

  | Keycloak role | Brainstem role |
  | --- | --- |
  | `brainstem-admin` | Administrator |
  | `brainstem-operator` | Operator |
  | `brainstem-viewer` | Viewer |

  Groups get these roles in hgd1-k8s. Today only `admins` has one, `brainstem-admin`.
- **Config:** the pipeline lives in the database and is edited in the Web UI.
  The chart seeds the example config once (`import: onInstall`) and never
  overwrites edits made in the UI.
- **Size:** the nodes have 4 GiB each. One core runs all three stages and
  holds the Laya model (about 1.5 GB), with a 2 GiB memory request/limit.
  It only runs on workers; api/web avoid its node and leave w01 available.
  Core updates use Recreate, so two models never load concurrently.
  The api and web each run 2 replicas. The model image is mounted as an
  image volume, not copied. This is a small, single-core deployment: add
  node memory before increasing model concurrency or loading busy pipelines.
- **Access:** an Ingress on class `internal` with a Let's Encrypt certificate.
  `brainstem.buunk.org` is a private hostname route on the tunnel
  `hgd1-internal`, with no public DNS record.

## Chart 2.2.0 workarounds

`release.yaml` allows 60 minutes for cold image pulls and gives the migration
Job the same deadline. It also works around two chart bugs fixed in source:

- Initial install disables Helm's readiness wait so the post-install config
  import can run before cores become ready. Upgrades still wait for readiness.
- A post-render patch adds `subPath: models` to the core's image-volume mount:
  the image root filesystem contains the bundle under `/models`.

Remove those two workarounds after upgrading to a published chart containing
both fixes (regular config-import Jobs and the image-volume subpath).

## Change it

- **Upgrade:** bump `spec.chart.spec.version` in `release.yaml` after a release.
  The image tag follows the chart's appVersion.
- **Secrets:** `sops deploy/oidc.sops.yaml`, using the keys in `/.sops.yaml`.
  The value must match the client secret in hgd1-k8s.

```sh
export KUBECONFIG=~/.kube/hgd1.yaml
flux reconcile kustomization brainstem --with-source
kubectl -n brainstem get pods,cluster,ingress
```
