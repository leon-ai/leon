# Create a tool for Leon AI

Leon is an open-source personal AI assistant. Skills run actions that call tool functions, which can use binaries.

## Goal

Implement `{TOOL_ALIAS_NAME}` as a class with methods that skill actions can call. {TOOL_DESCRIPTION}

{TOOL_PURPOSE_REQUIREMENT}

## Technical Requirements

- Tools are located under `tools/{TOOL_TOOLKIT_NAME}/{TOOL_NAME}/src/nodejs` and `tools/{TOOL_TOOLKIT_NAME}/{TOOL_NAME}/src/python`.
- The tool must belong to the `{TOOL_TOOLKIT_NAME}` toolkit.
- Declare a semver `version` in `tool.json`, starting at `1.0.0`. Bump it when the tool changes and record bundled tool changes in Leon's main `CHANGELOG.md`. For MCP tools, this version identifies Leon's integration definition, not the remote service.
- Create or edit `tools/{TOOL_TOOLKIT_NAME}/{TOOL_NAME}/tool.json`. Keep `description` to a concise routing summary. Put shared operational instructions in tool-level `progressive_guidance`, and function-specific instructions in each function's optional `progressive_guidance`. In progressive mode, tools with function guidance expose short function summaries first. Selected schemas and guidance load together before calls are constructed. Keep routing and safety guidance at the tool level. Declare binaries and resources and follow the OpenAI function-calling standard for function definitions.
- Implement the tool with the TypeScript SDK first, then use the Python SDK to implement the same behavior.
- Name the files `{TOOL_TS_FILE_NAME}` and `{TOOL_PYTHON_FILE_NAME}`.
- Review the parent classes in `sdk/base-tool.ts` and `sdk/base_tool.py`. Reuse SDK classes and functions for networking, settings and other shared operations.
- Leave temporary files for the OS to clean up.

### Tools that use binaries

For binaries from [leon-ai/leon-binaries](https://github.com/leon-ai/leon-binaries/tree/main/bins), find the tool and read its `README.md` for CLI usage. Review the implementation in `run_*.py`.

For example, see the Qwen3-TTS [README](https://raw.githubusercontent.com/leon-ai/leon-binaries/refs/heads/main/bins/qwen3_tts/README.md) and [source](https://raw.githubusercontent.com/leon-ai/leon-binaries/refs/heads/main/bins/qwen3_tts/run_qwen3_tts.py).

Follow `qwen3_asr-tool.ts` and `qwen3_asr_tool.py` when passing paths to a binary.

- For PyTorch paths such as `--torch_path`, use the bridge constant `PYTORCH_TORCH_PATH`.
- For NVIDIA library paths such as `--nvidia_libs_path`, use `NVIDIA_LIBS_PATH`.
- For resource paths such as `--resource_path`, use `this.getResourcePath()` or `self.get_resource_path()`.

### Tool examples

Review the Node.js and Python implementations of `qwen3_asr`, `ecapa`, `openai_audio` and `ytdlp` for examples of how tools use binaries and APIs.
