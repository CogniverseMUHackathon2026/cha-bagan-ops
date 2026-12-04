// Signed-in people for tests of the server's commands: runs a call as if handle() had resolved this session.
import { runAs, type Principal } from "../../apps/web/src/server/auth/principal";

export const ENGINEER: Principal = { id: "eng-1", displayName: "Test Engineer", role: "engineer" };
export const ADMIN: Principal = { id: "admin-1", displayName: "Test Admin", role: "admin" };

export const as = <T>(p: Principal, fn: () => Promise<T>): Promise<T> => runAs(p, fn);
