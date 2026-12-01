import { WorkflowEntrypoint } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import {
  NonRetryableMirrorError,
  handleApiRequest,
  reconcileSync,
  runSecondarySyncWorkflow,
} from "./core.js";

const RuntimeNonRetryableError = NonRetryableError || globalThis.NonRetryableError || Error;

export class SecondaryMirrorWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    return runSecondarySyncWorkflow(this.env, event, step, nonRetryableGuard);
  }
}

export default {
  async fetch(request, env) {
    try {
      return await handleApiRequest(request, env);
    } catch (error) {
      const status = error.message === "Unauthorized." ? 401 : 500;
      console.error(
        JSON.stringify({
          event: "secondary_sync_api_error",
          status,
          error: error.message,
        }),
      );
      return Response.json(
        {
          ok: false,
          error: error.message,
        },
        { status },
      );
    }
  },

  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(
      reconcileSync(env, {})
        .then((result) =>
          console.log(
            JSON.stringify({
              event: "secondary_sync_scheduled_reconcile",
              ...result,
            }),
          ),
        )
        .catch((error) =>
          console.error(
            JSON.stringify({
              event: "secondary_sync_scheduled_reconcile_failed",
              error: error.message,
            }),
          ),
        ),
    );
  },
};

async function nonRetryableGuard(fn) {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof NonRetryableMirrorError) {
      throw new RuntimeNonRetryableError(error.message);
    }
    throw error;
  }
}
