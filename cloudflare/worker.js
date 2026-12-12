import { handleMomLanding } from "./mom-landing.js";
export default {
  async fetch(request, env) {
    const landing = handleMomLanding(request);
    if (landing) return landing;
    return env.ASSETS.fetch(request);
  }
};
