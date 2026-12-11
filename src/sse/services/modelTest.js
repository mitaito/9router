/**
 * Marks a request as the "Test model" button of the dashboard. Such a request reaches the
 * provider even when the account is locked, and unlocks it when the model answers.
 * The value is this machine's CLI secret, so an API client cannot skip the locks.
 */
import { getConsistentMachineId } from "@/shared/utils/machineId";

const HEADER = "x-9r-model-test";
const token = () => getConsistentMachineId("9r-cli-auth");

export async function modelTestHeaders() {
  return { [HEADER]: await token() };
}

export async function isModelTest(request) {
  const value = request?.headers?.get?.(HEADER);
  return Boolean(value) && value === await token();
}
