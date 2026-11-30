export type { CatalogItem, CheckInput, CredentialView, InvokeRequest, InvokeResult, ProviderAdapter } from "./types";
export {
  SEED_CHECKED_AT,
  checkBindingSync,
  defaultCredentialRef,
  firstListedModel,
  specializeCliRef,
} from "./mock-adapter";
export {
  checkModel,
  fetchCredentialProbe,
  getProviderAdapter,
  invokeModel,
  rememberCredentials,
  setProviderTransport,
  takeCheckUsage,
} from "./http-adapter";

import { getProviderAdapter } from "./http-adapter";
import { getProviderAdapter as getMockAdapter } from "./mock-adapter";
import { clearSecrets } from "./vault";

export function listCatalog() {
  return getProviderAdapter().listCatalog();
}

export function saveApiKey(provider: string, secret: string) {
  return getMockAdapter().saveApiKey(provider, secret);
}

export function credentialViews() {
  return getProviderAdapter().credentialViews();
}

export function projectDataLeaksSecret(data: unknown) {
  return getMockAdapter().projectDataLeaksSecret(data);
}

export function clearCredentialSecrets() {
  clearSecrets();
}
