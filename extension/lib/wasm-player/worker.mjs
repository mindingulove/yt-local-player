import { selectFormats } from "./engine.mjs";
onmessage = async ({ data }) => {
  try { postMessage(await selectFormats(data)); }
  catch (error) { postMessage({ error: String(error.message || error).split("\n")[0] }); }
};
