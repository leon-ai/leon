// Shared category identifiers must remain usable without importing server runtime types.
export enum LLMDuties {
  Inference = 'inference',
  SkillRouter = 'skill-router',
  ActionCalling = 'action-calling',
  SlotFilling = 'slot-filling',
  Paraphrase = 'paraphrase',
  ReAct = 'react'
}

export enum InferencePurpose {
  ProviderTool = 'provider-tool',
  SessionTitle = 'session-title',
  Memory = 'memory',
  OwnerProfile = 'owner-profile',
  SelfModel = 'self-model',
  Experience = 'experience',
  Fyi = 'fyi',
  Pulse = 'pulse',
  PulsePlanning = 'pulse-planning',
  PulseReaction = 'pulse-reaction',
  ContextCompaction = 'context-compaction',
  ImageInspection = 'image-inspection'
}

// Request-time prompt families remain stable when the turn trace later labels
// an acting response as a tool call, plan update or answer.
export enum AgentPromptPhase {
  Acting = 'agent',
  Lookup = 'lookup',
  Desktop = 'desktop-decision',
  Browser = 'browser-decision',
  Review = 'review',
  Recovery = 'recovery',
  Finalization = 'finalization'
}
export enum LLMProviders {
  LlamaCPP = 'llamacpp',
  SGLang = 'sglang',
  Groq = 'groq',
  OpenRouter = 'openrouter',
  ZAI = 'zai',
  DeepSeek = 'deepseek',
  MiniMax = 'minimax',
  OpenAI = 'openai',
  Anthropic = 'anthropic',
  MoonshotAI = 'moonshotai',
  Cerebras = 'cerebras',
  HuggingFace = 'huggingface',
  Celeris = 'celeris',
  Mistral = 'mistral'
}
