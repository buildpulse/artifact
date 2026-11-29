import * as core from "@actions/core";

import { readInputs, runUpload } from "./uploadImpl";

Promise.resolve()
    .then(() => runUpload(readInputs()))
    .catch(err => core.setFailed((err as Error).message));
