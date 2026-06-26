import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  DATA_VIZ_ANALYSIS_PROMPT,
  DIAGRAM_UNDERSTANDING_PROMPT,
  ERROR_DIAGNOSIS_PROMPT,
  GENERAL_IMAGE_ANALYSIS_PROMPT,
  TEXT_EXTRACTION_PROMPT,
  UI_DIFF_CHECK_PROMPT,
  UI_TO_ARTIFACT_PROMPTS
} from "../prompts/index.js";
import type { ImageDetail, ToolMetadata, VisionCompletionResult } from "../types.js";
import { ApiError, CodexVisionError, errorMessage } from "../utils/errors.js";
import { withRetry } from "../utils/retry.js";
import { visionAnalysisService } from "../services/vision-service.js";

const imageDetailSchema = z
  .enum(["auto", "low", "high", "original"])
  .optional()
  .describe("Optional Codex Responses input_image detail. Defaults to CODEX_VISION_IMAGE_DETAIL or high.");

const toolOutputSchema = z.object({
  success: z.boolean(),
  data: z.string().optional(),
  error: z.string().optional(),
  metadata: z.record(z.unknown()).optional()
});

const toolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true
} as const;

function metadataFromResult(result: VisionCompletionResult): ToolMetadata {
  return {
    request_id: result.requestId,
    session_id: result.sessionId,
    endpoint: result.endpoint,
    model: result.model,
    image_count: result.imageCount,
    response_id: result.responseId
  };
}

function successResponse(result: VisionCompletionResult) {
  const output = {
    success: true,
    data: result.text,
    metadata: metadataFromResult(result)
  };

  return {
    content: [{ type: "text" as const, text: result.text }],
    structuredContent: output
  };
}

function errorResponse(error: unknown) {
  const message = errorMessage(error);
  return {
    isError: true,
    content: [{ type: "text" as const, text: `Error: ${message}` }],
    structuredContent: {
      success: false,
      error: message
    }
  };
}

async function executeTool(fn: () => Promise<VisionCompletionResult>) {
  try {
    const retryable = withRetry(fn, 2, 1000, (error) => {
      if (error instanceof ApiError) {
        return !(error.statusCode && error.statusCode >= 400 && error.statusCode < 500);
      }
      if (error instanceof CodexVisionError) {
        return false;
      }
      return true;
    });
    return successResponse(await retryable());
  } catch (error) {
    if (error instanceof CodexVisionError && !(error instanceof ApiError)) {
      console.warn("Vision MCP tool input failed", { code: error.code, message: errorMessage(error) });
    } else {
      console.error("Vision MCP tool execution failed", { error });
    }
    return errorResponse(error);
  }
}

const UiToArtifactSchema = z
  .object({
    image_source: z.string().min(1).describe("Local file path, remote URL, or data:image URL to the UI screenshot."),
    output_type: z
      .enum(["code", "prompt", "spec", "description"])
      .describe("Artifact to generate: code, prompt, spec, or description."),
    prompt: z
      .string()
      .min(1)
      .describe("Detailed instructions describing what to generate from the UI image."),
    image_detail: imageDetailSchema
  })
  .strict();

const TextExtractionSchema = z
  .object({
    image_source: z.string().min(1).describe("Local file path, remote URL, or data:image URL to the screenshot."),
    prompt: z.string().min(1).describe("Instructions for text extraction and formatting."),
    programming_language: z
      .string()
      .optional()
      .describe("Optional programming language hint if the screenshot contains code."),
    image_detail: imageDetailSchema
  })
  .strict();

const ErrorDiagnosisSchema = z
  .object({
    image_source: z.string().min(1).describe("Local file path, remote URL, or data:image URL to the error screenshot."),
    prompt: z.string().min(1).describe("Description of what needs diagnosis in the error screenshot."),
    context: z.string().optional().describe("Optional context about when or where the error occurred."),
    image_detail: imageDetailSchema
  })
  .strict();

const DiagramAnalysisSchema = z
  .object({
    image_source: z.string().min(1).describe("Local file path, remote URL, or data:image URL to the diagram."),
    prompt: z.string().min(1).describe("What you want to understand or extract from this diagram."),
    diagram_type: z.string().optional().describe("Optional diagram type hint, such as architecture, flowchart, UML, ER, or sequence."),
    image_detail: imageDetailSchema
  })
  .strict();

const DataVizSchema = z
  .object({
    image_source: z.string().min(1).describe("Local file path, remote URL, or data:image URL to the chart or dashboard."),
    prompt: z.string().min(1).describe("What insights or information to extract from this visualization."),
    analysis_focus: z.string().optional().describe("Optional focus area, such as trends, anomalies, comparisons, or metrics."),
    image_detail: imageDetailSchema
  })
  .strict();

const UiDiffSchema = z
  .object({
    expected_image_source: z.string().min(1).describe("Local file path, remote URL, or data:image URL to the expected/reference UI."),
    actual_image_source: z.string().min(1).describe("Local file path, remote URL, or data:image URL to the actual/current UI."),
    prompt: z.string().min(1).describe("Instructions for the comparison and aspects to focus on."),
    image_detail: imageDetailSchema
  })
  .strict();

const GeneralImageSchema = z
  .object({
    image_source: z.string().min(1).describe("Local file path, remote URL, or data:image URL to the image."),
    prompt: z.string().min(1).describe("Detailed description of what to analyze, extract, or understand from the image."),
    image_detail: imageDetailSchema
  })
  .strict();

const VideoAnalysisSchema = z
  .object({
    video_source: z.string().min(1).describe("Local file path or remote URL to the video."),
    prompt: z.string().min(1).describe("Detailed prompt describing what to analyze, extract, or understand from the video."),
    frame_count: z
      .number()
      .int()
      .min(1)
      .max(12)
      .optional()
      .describe("Optional number of frames to extract with ffmpeg before sending to Codex. Defaults to 4."),
    image_detail: imageDetailSchema
  })
  .strict();

const VIDEO_ANALYSIS_PROMPT = `You are an expert video analyst. You will receive sampled frames extracted from a video in chronological order. Analyze the visible sequence carefully, describe what happens, identify important objects/people/actions/text, and answer the user's request. Be explicit about any uncertainty caused by frame sampling.`;

export function registerVisionTools(server: McpServer): void {
  server.registerTool(
    "ui_to_artifact",
    {
      title: "UI To Artifact",
      description: `Convert UI screenshots into artifacts: frontend code, AI prompts, design specifications, or natural-language descriptions.

Use only for UI screenshots. Do not use for OCR-only screenshots, error messages, diagrams, or charts.`,
      inputSchema: UiToArtifactSchema,
      outputSchema: toolOutputSchema,
      annotations: toolAnnotations
    },
    async (params: z.infer<typeof UiToArtifactSchema>) => {
      const systemPrompt = UI_TO_ARTIFACT_PROMPTS[params.output_type];
      return executeTool(() =>
        visionAnalysisService.analyzeImages(
          systemPrompt,
          params.prompt,
          [params.image_source],
          "ui_to_artifact",
          params.image_detail as ImageDetail | undefined
        )
      );
    }
  );

  server.registerTool(
    "extract_text_from_screenshot",
    {
      title: "Extract Text From Screenshot",
      description: `Extract and recognize text from screenshots, including code, terminal output, logs, documentation, and UI copy.

Use when the user needs faithful OCR or text reconstruction from an image.`,
      inputSchema: TextExtractionSchema,
      outputSchema: toolOutputSchema,
      annotations: toolAnnotations
    },
    async (params: z.infer<typeof TextExtractionSchema>) => {
      const prompt = params.programming_language?.trim()
        ? `${params.prompt}\n\n<language_hint>The code is in ${params.programming_language}.</language_hint>`
        : params.prompt;
      return executeTool(() =>
        visionAnalysisService.analyzeImages(
          TEXT_EXTRACTION_PROMPT,
          prompt,
          [params.image_source],
          "extract_text_from_screenshot",
          params.image_detail as ImageDetail | undefined
        )
      );
    }
  );

  server.registerTool(
    "diagnose_error_screenshot",
    {
      title: "Diagnose Error Screenshot",
      description: `Diagnose screenshots of error messages, stack traces, exception dialogs, or failed command output.

Returns likely cause, actionable fixes, and prevention notes where possible.`,
      inputSchema: ErrorDiagnosisSchema,
      outputSchema: toolOutputSchema,
      annotations: toolAnnotations
    },
    async (params: z.infer<typeof ErrorDiagnosisSchema>) => {
      const prompt = params.context?.trim()
        ? `${params.prompt}\n\n<error_context>This error occurred ${params.context}.</error_context>`
        : params.prompt;
      return executeTool(() =>
        visionAnalysisService.analyzeImages(
          ERROR_DIAGNOSIS_PROMPT,
          prompt,
          [params.image_source],
          "diagnose_error_screenshot",
          params.image_detail as ImageDetail | undefined
        )
      );
    }
  );

  server.registerTool(
    "understand_technical_diagram",
    {
      title: "Understand Technical Diagram",
      description: `Analyze technical diagrams including architecture diagrams, flowcharts, UML, ER diagrams, network diagrams, and sequence diagrams.`,
      inputSchema: DiagramAnalysisSchema,
      outputSchema: toolOutputSchema,
      annotations: toolAnnotations
    },
    async (params: z.infer<typeof DiagramAnalysisSchema>) => {
      const prompt = params.diagram_type?.trim()
        ? `${params.prompt}\n\n<diagram_type_hint>This is a ${params.diagram_type} diagram.</diagram_type_hint>`
        : params.prompt;
      return executeTool(() =>
        visionAnalysisService.analyzeImages(
          DIAGRAM_UNDERSTANDING_PROMPT,
          prompt,
          [params.image_source],
          "understand_technical_diagram",
          params.image_detail as ImageDetail | undefined
        )
      );
    }
  );

  server.registerTool(
    "analyze_data_visualization",
    {
      title: "Analyze Data Visualization",
      description: `Analyze charts, graphs, dashboards, and other data visualizations to extract metrics, trends, anomalies, and recommendations.`,
      inputSchema: DataVizSchema,
      outputSchema: toolOutputSchema,
      annotations: toolAnnotations
    },
    async (params: z.infer<typeof DataVizSchema>) => {
      const prompt = params.analysis_focus?.trim()
        ? `${params.prompt}\n\n<analysis_focus>Focus particularly on: ${params.analysis_focus}.</analysis_focus>`
        : params.prompt;
      return executeTool(() =>
        visionAnalysisService.analyzeImages(
          DATA_VIZ_ANALYSIS_PROMPT,
          prompt,
          [params.image_source],
          "analyze_data_visualization",
          params.image_detail as ImageDetail | undefined
        )
      );
    }
  );

  server.registerTool(
    "ui_diff_check",
    {
      title: "UI Diff Check",
      description: `Compare an expected/reference UI screenshot with an actual/current UI screenshot and report visual implementation differences.`,
      inputSchema: UiDiffSchema,
      outputSchema: toolOutputSchema,
      annotations: toolAnnotations
    },
    async (params: z.infer<typeof UiDiffSchema>) => {
      const prompt = `<images>
The first image is the EXPECTED/REFERENCE design.
The second image is the ACTUAL/CURRENT implementation.
</images>

${params.prompt}`;
      return executeTool(() =>
        visionAnalysisService.analyzeImages(
          UI_DIFF_CHECK_PROMPT,
          prompt,
          [params.expected_image_source, params.actual_image_source],
          "ui_diff_check",
          params.image_detail as ImageDetail | undefined
        )
      );
    }
  );

  server.registerTool(
    "analyze_image",
    {
      title: "Analyze Image",
      description: `General-purpose image analysis for cases not covered by the specialized tools. Use as a fallback for flexible visual understanding.`,
      inputSchema: GeneralImageSchema,
      outputSchema: toolOutputSchema,
      annotations: toolAnnotations
    },
    async (params: z.infer<typeof GeneralImageSchema>) =>
      executeTool(() =>
        visionAnalysisService.analyzeImages(
          GENERAL_IMAGE_ANALYSIS_PROMPT,
          params.prompt,
          [params.image_source],
          "analyze_image",
          params.image_detail as ImageDetail | undefined
        )
      )
  );

  server.registerTool(
    "analyze_video",
    {
      title: "Analyze Video",
      description: `Analyze a local or remote video by extracting sampled frames with ffmpeg and sending them to Codex vision analysis.

Requires ffmpeg on PATH. For precise video work, extract important frames manually and use analyze_image or ui_diff_check.`,
      inputSchema: VideoAnalysisSchema,
      outputSchema: toolOutputSchema,
      annotations: toolAnnotations
    },
    async (params: z.infer<typeof VideoAnalysisSchema>) =>
      executeTool(() =>
        visionAnalysisService.analyzeVideo(
          VIDEO_ANALYSIS_PROMPT,
          params.prompt,
          params.video_source,
          "analyze_video",
          params.frame_count,
          params.image_detail as ImageDetail | undefined
        )
      )
  );
}
