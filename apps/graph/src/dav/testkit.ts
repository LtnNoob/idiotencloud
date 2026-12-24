// Testhilfe: Attrappen-Adapter und Test-Anmeldung einsetzen (nur aus Tests verwenden).
import { setDavAuthenticator, setDavBackendFactory } from "./context.js";
import { FakeDavBackend } from "./fake.js";

export function useFake(backend = new FakeDavBackend()) {
  setDavAuthenticator(async () => ({
    id: "u1", username: "alex", email: backend.owner, name: backend.ownerName, groups: [], scopes: [], token: "t", claims: {},
  }));
  setDavBackendFactory(async () => backend);
  return backend;
}
