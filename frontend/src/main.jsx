import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";

const SUPPORTED_EXTENSIONS = ["mp3", "wav", "flac", "m4a", "aac", "ogg", "opus"];
const LIGHT_MODEL = "uvr_mdx_inst_hq_3";
const MODEL_STORAGE_KEY = "split-my-music:last-model-id";
const STAGE_ORDER = ["uploading", "preparing", "downloading_model", "separating", "exporting"];

function formatSize(bytes) {
  return bytes > 1048576
    ? `${(bytes / 1048576).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function formatTime(seconds) {
  seconds = Math.floor(seconds);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function StageList({ stage }) {
  const stages = [
    ["uploading", "Upload"],
    ["preparing", "Prepare audio"],
    ["downloading_model", "Get the AI model"],
    ["separating", "Separate"],
    ["exporting", "Save files"],
  ];
  const activeIndex = STAGE_ORDER.indexOf(stage);

  return (
    <ol className="stages" aria-label="Processing stages">
      {stages.map(([id, label], index) => (
        <li
          key={id}
          className={index < activeIndex ? "done" : index === activeIndex ? "active" : ""}
        >
          {label}
        </li>
      ))}
    </ol>
  );
}

function App() {
  const [config, setConfig] = useState(null);
  const [goal, setGoal] = useState("vocals_music");
  const [modelId, setModelId] = useState("");
  const [outputs, setOutputs] = useState([]);
  const [format, setFormat] = useState("wav");
  const [activeTab, setActiveTab] = useState("single");
  const [file, setFile] = useState(null);
  const [fileMessage, setFileMessage] = useState("");
  const [fileInvalid, setFileInvalid] = useState(false);
  const [folderFiles, setFolderFiles] = useState([]);
  const [folderName, setFolderName] = useState("");
  const [skippedFolderFiles, setSkippedFolderFiles] = useState(0);
  const [batchResults, setBatchResults] = useState([]);
  const [batchIndex, setBatchIndex] = useState(0);
  const [view, setView] = useState("setup");
  const [stage, setStage] = useState("uploading");
  const [stageMessage, setStageMessage] = useState("Starting...");
  const [uploadPercent, setUploadPercent] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [job, setJob] = useState(null);
  const [error, setError] = useState(null);
  const [lastModelId, setLastModelId] = useState("");
  const fileInputRef = useRef(null);
  const folderInputRef = useRef(null);
  const pollRef = useRef(null);
  const timerRef = useRef(null);
  const startTimeRef = useRef(0);
  const batchRef = useRef(null);

  const goalObject = config?.goals.find((item) => item.id === goal);
  const modelObject = config?.models.find((item) => item.id === modelId);
  const startHint = !file
    ? "Choose a song to begin."
    : outputs.length === 0
      ? "Pick at least one file you want to get."
      : "";

  async function loadConfig() {
    try {
      const response = await fetch("/api/config");
      if (!response.ok) throw new Error();
      const nextConfig = await response.json();
      setConfig(nextConfig);

      let savedModelId = null;
      try {
        savedModelId = window.localStorage.getItem(MODEL_STORAGE_KEY);
      } catch (storageError) {
        console.warn("Could not read the saved model preference.", storageError);
      }

      const initialGoal = nextConfig.goals.find((item) => item.id === goal);
      if (initialGoal) {
        const savedModel = nextConfig.models.find((item) =>
          item.id === savedModelId
          && nextConfig.goals.some((configuredGoal) => configuredGoal.id === item.goal),
        );
        const nextModel = savedModel
          || nextConfig.models.find((item) => item.id === initialGoal.default_model_id);
        if (nextModel) {
          setGoal(nextModel.goal);
          setModelId(nextModel.id);
          setOutputs(nextModel.outputs);
        }
      }
    } catch {
      setError({
        message: "Could not reach the Split My Music server.",
        suggestion: "Check that the server is running, then reload this page.",
      });
      setView("error");
    }
  }

  useEffect(() => {
    loadConfig();
    return () => {
      clearInterval(pollRef.current);
      clearInterval(timerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!modelId) return;
    try {
      window.localStorage.setItem(MODEL_STORAGE_KEY, modelId);
    } catch (storageError) {
      console.warn("Could not save the model preference.", storageError);
    }
  }, [modelId]);

  function selectGoal(id) {
    setGoal(id);
    const selectedGoal = config.goals.find((item) => item.id === id);
    if (!selectedGoal) return;
    setModelId(selectedGoal.default_model_id);
    const model = config.models.find((item) => item.id === selectedGoal.default_model_id);
    if (model) setOutputs(model.outputs);
  }

  function selectModel(id) {
    setModelId(id);
    const model = config.models.find((item) => item.id === id);
    if (!model) return;
    setGoal(model.goal);
    setOutputs(model.outputs);
  }

  function toggleOutput(id) {
    setOutputs((current) =>
      current.includes(id)
        ? current.filter((output) => output !== id)
        : [...current, id],
    );
  }

  function setSelectedFile(selectedFile) {
    if (!selectedFile) return;
    setFileInvalid(false);
    const extension = (selectedFile.name.split(".").pop() || "").toLowerCase();

    if (!SUPPORTED_EXTENSIONS.includes(extension)) {
      setFile(null);
      setFileInvalid(true);
      setFileMessage("That file type is not supported. Please choose an MP3, WAV, FLAC, M4A, AAC, OGG or OPUS file.");
    } else if (selectedFile.size === 0) {
      setFile(null);
      setFileInvalid(true);
      setFileMessage("That file is empty. Please choose another one.");
    } else if (selectedFile.size > config.limits.max_upload_mb * 1048576) {
      setFile(null);
      setFileInvalid(true);
      setFileMessage(`That file is ${formatSize(selectedFile.size)}, which is over the ${config.limits.max_upload_mb} MB limit.`);
    } else {
      setFile(selectedFile);
      setFileMessage(`Selected: ${selectedFile.name} (${formatSize(selectedFile.size)})`);
    }
  }

  function setSelectedFolder(selectedFiles) {
    const allFiles = Array.from(selectedFiles);
    const acceptedFiles = allFiles.filter((selectedFile) => {
      const extension = (selectedFile.name.split(".").pop() || "").toLowerCase();
      return SUPPORTED_EXTENSIONS.includes(extension)
        && selectedFile.size > 0
        && selectedFile.size <= config.limits.max_upload_mb * 1048576;
    }).sort((a, b) => a.webkitRelativePath.localeCompare(b.webkitRelativePath));
    const firstPath = allFiles[0]?.webkitRelativePath || "";

    setFolderName(firstPath.split("/")[0] || "Selected folder");
    setFolderFiles(acceptedFiles);
    setSkippedFolderFiles(allFiles.length - acceptedFiles.length);
    setBatchResults([]);
    if (folderInputRef.current) folderInputRef.current.value = "";
  }

  function clearTimers() {
    clearInterval(timerRef.current);
    clearInterval(pollRef.current);
  }

  function showError(nextError, canRetry = true) {
    clearTimers();
    setError({ ...nextError, canRetry });
    setView("error");
  }

  function finishBatchFile(index, result) {
    const batch = batchRef.current;
    if (!batch || batch.index !== index) return;
    clearInterval(pollRef.current);
    batch.results.push(result);
    setBatchResults([...batch.results]);
    setTimeout(() => runBatchFile(index + 1), 0);
  }

  function runBatchFile(index) {
    const batch = batchRef.current;
    if (!batch) return;
    if (index >= batch.files.length) {
      clearTimers();
      batchRef.current = null;
      setView("batch-results");
      return;
    }

    batch.index = index;
    setBatchIndex(index);
    start(batch.files[index], undefined, index);
  }

  function pollJob(jobId, batchFileIndex = null) {
    clearInterval(pollRef.current);

    const poll = async () => {
      try {
        const response = await fetch(`/api/jobs/${jobId}`);
        const nextJob = await response.json();
        if (!response.ok) return;

        if (nextJob.status === "completed") {
          if (batchFileIndex !== null) {
            finishBatchFile(batchFileIndex, {
              name: batchRef.current?.files[batchFileIndex]?.webkitRelativePath || "",
              job: nextJob,
            });
          } else {
            clearTimers();
            setJob(nextJob);
            setView(nextJob.files.length ? "results" : "empty");
          }
        } else if (nextJob.status === "failed") {
          if (batchFileIndex !== null) {
            finishBatchFile(batchFileIndex, {
              name: batchRef.current?.files[batchFileIndex]?.webkitRelativePath || "",
              error: nextJob.error || { message: "This file could not be processed." },
            });
          } else {
            showError(nextJob.error || {});
          }
        } else {
          setStage(nextJob.stage === "queued" ? "uploading" : nextJob.stage);
          setStageMessage(
            nextJob.stage === "queued"
              ? `Waiting for your turn in the queue...${batchFileIndex === null ? "" : ` (${batchFileIndex + 1}/${batchRef.current?.files.length})`}`
              : `${nextJob.stage_message}${batchFileIndex === null ? "" : ` — ${batchRef.current?.files[batchFileIndex]?.name || ""} (${batchFileIndex + 1}/${batchRef.current?.files.length})`}`,
          );
        }
      } catch {
        // A transient polling failure is retried on the next interval.
      }
    };

    poll();
    pollRef.current = setInterval(poll, 1500);
  }

  function start(fileToUpload = file, modelOverride, batchFileIndex = null) {
    if (!fileToUpload) return;
    const selectedModel = modelOverride || modelId;
    setLastModelId(selectedModel);
    setView("progress");
    setStage("uploading");
    setStageMessage(batchFileIndex === null
      ? "Uploading your song..."
      : `Uploading ${fileToUpload.name} (${batchFileIndex + 1}/${batchRef.current?.files.length})...`);
    setUploadPercent(0);
    startTimeRef.current = Date.now();
    clearInterval(timerRef.current);
    timerRef.current = setInterval(() => {
      setElapsed((Date.now() - startTimeRef.current) / 1000);
    }, 1000);

    const formData = new FormData();
    formData.append("file", fileToUpload);
    formData.append("goal", goal);
    formData.append("model", selectedModel);
    formData.append("outputs", outputs.join(","));
    formData.append("output_format", format);

    const request = new XMLHttpRequest();
    request.open("POST", "/api/jobs");
    request.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        setUploadPercent(Math.round((event.loaded / event.total) * 100));
      }
    };
    request.onerror = () => {
      const uploadError = {
        message: "The upload was interrupted.",
        suggestion: "Check your connection to the server and try again.",
      };
      if (batchFileIndex !== null) {
        finishBatchFile(batchFileIndex, { name: fileToUpload.webkitRelativePath, error: uploadError });
      } else {
        showError(uploadError);
      }
    };
    request.onload = () => {
      let body = {};
      try {
        body = JSON.parse(request.responseText);
      } catch {
        body = {};
      }
      if (request.status === 202) {
        pollJob(body.id, batchFileIndex);
      } else if (batchFileIndex !== null) {
        finishBatchFile(batchFileIndex, {
          name: fileToUpload.webkitRelativePath,
          error: body.error || {
            message: "The server could not accept this file.",
            suggestion: "Try a different file.",
          },
        });
      } else {
        showError(body.error || {
          message: "The server could not accept this file.",
          suggestion: "Try again with another file.",
        });
      }
    };
    request.send(formData);
  }

  function startBatch() {
    if (!folderFiles.length || outputs.length === 0) return;
    clearTimers();
    const batch = { files: folderFiles, index: 0, results: [] };
    batchRef.current = batch;
    setBatchResults([]);
    setBatchIndex(0);
    runBatchFile(0);
  }

  function reset(clearFile) {
    clearTimers();
    batchRef.current = null;
    if (clearFile) {
      setFile(null);
      setFileMessage("");
      if (fileInputRef.current) fileInputRef.current.value = "";
      setFolderFiles([]);
      setFolderName("");
      setSkippedFolderFiles(0);
      setBatchResults([]);
      if (folderInputRef.current) folderInputRef.current.value = "";
    }
    loadConfig();
    setView("setup");
  }

  function useLightModel() {
    setGoal("vocals_music");
    setModelId(LIGHT_MODEL);
    const model = config?.models.find((item) => item.id === LIGHT_MODEL);
    if (model) setOutputs(model.outputs);
    setTimeout(() => start(LIGHT_MODEL), 0);
  }

  if (!config && view !== "error") {
    return <main className="wrap"><p className="panel">Loading...</p></main>;
  }

  const heavyError = lastModelId &&
    lastModelId !== LIGHT_MODEL &&
    ["OUT_OF_MEMORY", "DEVICE_INCOMPATIBLE", "PROCESSING_FAILED", "MODEL_LOAD_FAILED", "MODEL_DOWNLOAD_FAILED"].includes(error?.code);

  return (
    <>
      <header className="hero">
        <div className="wrap hero-inner">
          <div className="brand">
            <img src="/favicon.svg" alt="" width="44" height="44" />
            <div>
              <h1>Split My Music</h1>
              <p className="tagline">Pull a song apart: vocals, music, drums, bass and more.</p>
            </div>
          </div>
          <ul className="badges" aria-label="Server information">
            <li className="badge">{config ? `Processing on: ${config.hardware.device_label}` : "Checking device…"}</li>
            <li className="badge">Runs on your own server</li>
            <li className="badge">Models are saved for next time</li>
          </ul>
        </div>
      </header>

      <main id="main" className="wrap">
        {view === "setup" && (
          <section aria-labelledby="setupTitle">
            <h2 id="setupTitle" className="sr-only">Set up your separation</h2>
            <nav className="tab-nav" role="tablist" aria-label="Choose how to add audio">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "single"}
                className={`tab${activeTab === "single" ? " active" : ""}`}
                onClick={() => setActiveTab("single")}
              >
                Single song
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "folder"}
                className={`tab${activeTab === "folder" ? " active" : ""}`}
                onClick={() => setActiveTab("folder")}
              >
                Folder batch
              </button>
            </nav>
            <form onSubmit={(event) => { event.preventDefault(); activeTab === "folder" ? startBatch() : start(); }} noValidate>
              {activeTab === "single"
                ?
                <fieldset className="step">
                <legend><span className="num">1</span> Choose a song</legend>
                <div
                  className="dropzone"
                  role="button"
                  tabIndex="0"
                  aria-describedby="dropHelp"
                  aria-label="Choose an audio file, or drop one here"
                  onClick={() => fileInputRef.current?.click()}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      fileInputRef.current?.click();
                    }
                  }}
                  onDragEnter={(event) => { event.preventDefault(); event.currentTarget.classList.add("over"); }}
                  onDragOver={(event) => { event.preventDefault(); event.currentTarget.classList.add("over"); }}
                  onDragLeave={(event) => { event.preventDefault(); event.currentTarget.classList.remove("over"); }}
                  onDrop={(event) => {
                    event.preventDefault();
                    event.currentTarget.classList.remove("over");
                    setSelectedFile(event.dataTransfer.files[0]);
                  }}
                >
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".mp3,.wav,.flac,.m4a,.aac,.ogg,.opus,audio/*"
                    hidden
                    onChange={(event) => setSelectedFile(event.target.files[0])}
                  />
                  <svg aria-hidden="true" width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>
                  <p className="drop-main">{file ? "Change song" : <>Drop an audio file here, or <span className="link">browse</span></>}</p>
                  <p className="muted" id="dropHelp">MP3, WAV, FLAC, M4A, AAC, OGG or OPUS · up to <span>{config.limits.max_upload_mb}</span> MB · <span>{config.limits.max_duration_minutes}</span> minutes</p>
                </div>
                {fileMessage && <p className={`file-info${fileInvalid ? " bad" : ""}`}>{fileMessage}</p>}
                </fieldset>
                :
                <fieldset className="step">
                <legend><span className="num">1</span> Choose a folder of songs</legend>
                <input
                  ref={folderInputRef}
                  className="folder-input"
                  type="file"
                  multiple
                  webkitdirectory=""
                  directory=""
                  accept=".mp3,.wav,.flac,.m4a,.aac,.ogg,.opus,audio/*"
                  onChange={(event) => setSelectedFolder(event.target.files)}
                  aria-label="Choose a folder containing audio files"
                  hidden
                />
                <button type="button" className="btn ghost" onClick={() => folderInputRef.current?.click()}>
                  Choose folder
                </button>
                <p className="muted">Choose a folder and supported audio files inside it will be processed one at a time. Files stay on your device until uploaded individually for processing.</p>
                {folderName && (
                  <div className="folder-summary" aria-live="polite">
                    <strong>{folderName}</strong>
                    <span>{folderFiles.length} supported audio {folderFiles.length === 1 ? "file" : "files"}</span>
                    {skippedFolderFiles > 0 && <span className="tag warn">{skippedFolderFiles} unsupported, empty or over-limit skipped</span>}
                    {folderFiles.length > 0 && (
                      <ul className="folder-file-list">
                        {folderFiles.slice(0, 5).map((folderFile) => (
                          <li key={folderFile.webkitRelativePath}>{folderFile.webkitRelativePath}</li>
                        ))}
                        {folderFiles.length > 5 && <li>and {folderFiles.length - 5} more...</li>}
                      </ul>
                    )}
                    {folderFiles.length === 0 && <p className="hint">No supported audio files found within this folder.</p>}
                  </div>
                )}
              </fieldset>}

              <fieldset className="step">
                <legend><span className="num">2</span> What do you want to separate?</legend>
                <div className="goals" role="radiogroup" aria-label="Separation goal">
                  {config.goals.map((item) => (
                    <label className="goal" key={item.id}>
                      <input type="radio" name="goal" value={item.id} checked={goal === item.id} onChange={() => selectGoal(item.id)} />
                      <strong>{item.label}</strong>
                      <span>{item.description}</span>
                    </label>
                  ))}
                </div>
                <div className="tracks-block">
                  <p className="label" id="tracksLabel">Files you will get</p>
                  <div className="pills" role="group" aria-labelledby="tracksLabel">
                    {modelObject?.outputs.map((output) => (
                      <label className="pill" key={output} title={config.tracks[output].description}>
                        <input type="checkbox" checked={outputs.includes(output)} onChange={() => toggleOutput(output)} />
                        <span>{config.tracks[output].label}</span>
                      </label>
                    ))}
                  </div>
                </div>
              </fieldset>

              <fieldset className="step">
                <legend><span className="num">3</span> File format</legend>
                <div className="segmented" role="radiogroup" aria-label="Output format">
                  {config.output_formats.map((item) => (
                    <label className="seg" key={item.id}>
                      <input type="radio" name="format" value={item.id} checked={format === item.id} onChange={() => setFormat(item.id)} />
                      <span>{item.label}</span>
                    </label>
                  ))}
                </div>
                <p className="muted">{config.output_formats.find((item) => item.id === format)?.description}</p>

                <details className="advanced">
                  <summary>Advanced: choose the AI model</summary>
                  <div className="advanced-body">
                    <label htmlFor="modelSelect" className="label">Model</label>
                    <select id="modelSelect" value={modelId} onChange={(event) => selectModel(event.target.value)}>
                      {config.models.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}
                    </select>
                    {modelObject && (
                      <div className="model-info" aria-live="polite">
                        <div>{modelObject.description}</div>
                        <div>
                          <span className={`tag ${modelObject.cached ? "ok" : "warn"}`}>{modelObject.cache_status}</span>
                          <span className="tag neutral">{modelObject.architecture}</span>
                          <span className={`tag ${modelObject.recommended_device === "gpu_recommended" ? "warn" : "ok"}`}>
                            {modelObject.recommended_device === "gpu_recommended" ? "GPU recommended (slow on CPU)" : "Works on CPU and GPU"}
                          </span>
                        </div>
                        <div className="muted">Files it can create: {modelObject.outputs.map((id) => config.tracks[id].label).join(", ")}. License: {modelObject.license_note}</div>
                      </div>
                    )}
                    <p className="muted">Only tested models are listed. Each one only offers the files it can really create.</p>
                  </div>
                </details>
              </fieldset>

              <div className="actions">
                {activeTab === "single" ? (
                  <>
                    <button type="submit" className="btn primary" disabled={Boolean(startHint)}>Split my song</button>
                    <p className="muted">{startHint}</p>
                  </>
                ) : (
                  <>
                    <button type="submit" className="btn primary" disabled={!folderFiles.length || outputs.length === 0}>
                      Process {folderFiles.length || ""} {folderFiles.length === 1 ? "song" : "songs"}
                    </button>
                    {outputs.length === 0 && <p className="muted">Pick at least one output file to continue.</p>}
                  </>
                )}
              </div>
            </form>
          </section>
        )}

        {view === "progress" && (
          <section className="panel" aria-labelledby="progTitle">
            <h2 id="progTitle" tabIndex="-1">Working on it…</h2>
            {batchRef.current && (
              <p className="muted">Folder batch — file {batchIndex + 1} of {folderFiles.length}</p>
            )}
            <StageList stage={stage} />
            <p className="stage-msg" role="status" aria-live="polite">{stageMessage}</p>
            <div className="bar"><div className="bar-fill" style={{ width: `${uploadPercent}%` }} /></div>
            <p className="muted">Time so far: {formatTime(elapsed)}. This can take a few minutes on CPU — you can leave this tab open.</p>
          </section>
        )}

        {view === "results" && (
          <section className="panel" aria-labelledby="resTitle">
            <div className="res-head">
              <div>
                <h2 id="resTitle" tabIndex="-1">Your files are ready</h2>
                <p className="muted">Finished in {formatTime(job.elapsed_seconds || 0)} · {job.model.name} · {job.files[0].format_label}</p>
              </div>
              <div className="res-actions">
                <a className="btn primary" href={job.zip_url}>Download all (.zip)</a>
                <button type="button" className="btn ghost" onClick={() => reset(true)}>Split another song</button>
              </div>
            </div>
            <div className="track-list">
              {job.files.map((item) => (
                <article className="track" key={item.id}>
                  <div>
                    <h3>{item.label}</h3>
                    <div className="meta">{item.description} · {item.format_label} · {formatSize(item.size_bytes)}</div>
                  </div>
                  <a className="btn ghost small" href={item.download_url} aria-label={`Download ${item.label}`}>Download</a>
                  <audio controls preload="none" src={item.stream_url} aria-label={`Play ${item.label}`} />
                </article>
              ))}
            </div>
          </section>
        )}

        {view === "batch-results" && (
          <section className="panel" aria-labelledby="batchTitle">
            <div className="res-head">
              <div>
                <h2 id="batchTitle" tabIndex="-1">Folder processing complete</h2>
                <p className="muted">
                  {batchResults.filter((item) => item.job).length} completed · {batchResults.filter((item) => item.error).length} failed
                  {folderName ? ` · ${folderName}` : ""}
                </p>
              </div>
              <button type="button" className="btn ghost" onClick={() => { reset(true); setActiveTab("folder"); }}>Process another folder</button>
            </div>
            <div className="batch-results">
              {batchResults.map((result, index) => (
                <details className={`batch-item${result.error ? " batch-failed" : ""}`} key={`${result.name}-${index}`}>
                  <summary>
                    <span>{result.name}</span>
                    <span className={`tag ${result.error ? "warn" : "ok"}`}>{result.error ? "Failed" : "Complete"}</span>
                  </summary>
                  {result.error ? (
                    <p className="hint">{result.error.message}{result.error.suggestion ? ` ${result.error.suggestion}` : ""}</p>
                  ) : (
                    <>
                      <div className="res-actions">
                        {result.job.zip_url && <a className="btn primary small" href={result.job.zip_url}>Download this song (.zip)</a>}
                      </div>
                      <div className="track-list">
                        {result.job.files.map((item) => (
                          <article className="track" key={item.id}>
                            <div>
                              <h3>{item.label}</h3>
                              <div className="meta">{item.description} · {item.format_label} · {formatSize(item.size_bytes)}</div>
                            </div>
                            <a className="btn ghost small" href={item.download_url} aria-label={`Download ${item.label}`}>Download</a>
                            <audio controls preload="none" src={item.stream_url} aria-label={`Play ${item.label}`} />
                          </article>
                        ))}
                      </div>
                    </>
                  )}
                </details>
              ))}
            </div>
          </section>
        )}

        {view === "error" && (
          <section className="panel error" role="alert" aria-labelledby="errTitle">
            <h2 id="errTitle" tabIndex="-1">That didn&apos;t work</h2>
            <p>{error?.message || "Something went wrong."}</p>
            {error?.suggestion && <p className="hint">{error.suggestion}</p>}
            <div className="res-actions">
              {error?.canRetry !== false && file && <button type="button" className="btn primary" onClick={start}>Try again</button>}
              {heavyError && <button type="button" className="btn ghost" onClick={useLightModel}>Use the lighter model</button>}
              <button type="button" className="btn ghost" onClick={() => reset(true)}>Choose another file</button>
            </div>
          </section>
        )}

        {view === "empty" && (
          <section className="panel">
            <h2>No files were created</h2>
            <p>The song finished, but nothing came out. Try a different song or model.</p>
            <button type="button" className="btn primary" onClick={() => reset(true)}>Start over</button>
          </section>
        )}
      </main>

      <footer className="wrap foot">
        <p>Your music is processed only on the machine running Split My Music. Finished files are deleted automatically after <span>{config?.limits.retention_hours || 24}</span> hours.</p>
        <p>Powered by <a href="https://github.com/nomadkaraoke/python-audio-separator" target="_blank" rel="noopener">python-audio-separator</a>. Models by Ultimate Vocal Remover contributors and Meta AI (Demucs). Please only process music you have the right to use.</p>
      </footer>
    </>
  );
}

createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
