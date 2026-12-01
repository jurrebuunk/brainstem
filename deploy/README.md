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
| `laya.sops.yaml` | The Bifrost virtual key for remote Laya (`brainstem-laya`, key `api-key`) |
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
- **Laya:** remote. Cores send decisions to Bifrost
  (`POST http://api.bifrost.svc.cluster.local/v1/decisions`, model
  `typesafe/auto`, Bearer virtual key from `brainstem-laya`), which forwards
  to the Laya server on hgd1-gpu1. Bifrost admits this namespace with the
  `brainstem-inference-ingress` NetworkPolicy in hgd1-bifrost; egress is
  allowed by `components/egress/default` (any pod in the cluster).
- **Size:** no model in the cluster. Two cores run all three stages with
  256 MiB requested and 512 MiB limit each. The api and web each run 2
  replicas.
- **Access:** an Ingress on class `internal` with a Let's Encrypt certificate.
  `brainstem.buunk.org` is a private hostname route on the tunnel
  `hgd1-internal`, with no public DNS record.

## Change it

- **Upgrade:** bump `spec.chart.spec.version` in `release.yaml` after a release.
  The image tag follows the chart's appVersion.
- **Secrets:** `sops deploy/oidc.sops.yaml`, using the keys in `/.sops.yaml`.
  The value must match the client secret in hgd1-k8s.
  `sops deploy/laya.sops.yaml` holds the Bifrost virtual key; the cores pick
  up a new key when they restart.

```sh
export KUBECONFIG=~/.kube/hgd1.yaml
flux reconcile kustomization brainstem --with-source
kubectl -n brainstem get pods,cluster,ingress
```
