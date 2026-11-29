import * as core from "@actions/core";

import { readInputs, runDownload } from "./downloadImpl";

Promise.resolve()
    .then(() => runDownload(readInputs()))
    .catch(err => core.setFailed((err as Error).message));
