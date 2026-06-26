import type { ImageDetail, InputImage, VisionCompletionResult } from "../types.js";
import { ValidationError } from "../utils/errors.js";
import { codexClient } from "./codex-client.js";
import { configuredImageDetail, imageSourceToInputImage, videoSourceToInputImages } from "./media.js";

export class VisionAnalysisService {
  validatePrompt(prompt: string, toolName: string): void {
    if (!prompt || prompt.trim().length === 0) {
      throw new ValidationError(`Prompt is required for ${toolName}.`);
    }
  }

  async analyzeImages(
    systemPrompt: string,
    userPrompt: string,
    imageSources: string[],
    toolName: string,
    detail: ImageDetail = configuredImageDetail()
  ): Promise<VisionCompletionResult> {
    this.validatePrompt(userPrompt, toolName);
    if (imageSources.length === 0) {
      throw new ValidationError(`At least one image source is required for ${toolName}.`);
    }

    const images: InputImage[] = [];
    for (const imageSource of imageSources) {
      images.push(await imageSourceToInputImage(imageSource, detail));
    }

    return codexClient.completeVision(systemPrompt, userPrompt, images);
  }

  async analyzeVideo(
    systemPrompt: string,
    userPrompt: string,
    videoSource: string,
    toolName: string,
    frameCount?: number | null,
    detail: ImageDetail = configuredImageDetail()
  ): Promise<VisionCompletionResult> {
    this.validatePrompt(userPrompt, toolName);
    const images = await videoSourceToInputImages(videoSource, frameCount, detail);
    const enhancedPrompt = `<video_frames>
The attached images are sampled frames extracted from the video source in chronological order.
</video_frames>

${userPrompt}`;
    return codexClient.completeVision(systemPrompt, enhancedPrompt, images);
  }
}

export const visionAnalysisService = new VisionAnalysisService();
