const ffmpeg = require('fluent-ffmpeg');
const ffmpegStatic = require('ffmpeg-static');
const path = require('path');
const fs = require('fs');
const Job = require('../models/Job');
ffmpeg.setFfmpegPath(ffmpegStatic);
class FFmpegProcessor {
  constructor(jobId) {
    this.jobId = jobId;
    this.job = null;
  }

  async process() {
    try {
      await Job.findOneAndUpdate(
        { jobId: this.jobId },
        { status: 'processing', progress: 10 }
      );
      this.job = await Job.findOne({ jobId: this.jobId });
      if (!this.job) {
        throw new Error('Job not found');
      }
      const inputPath = path.isAbsolute(this.job.originalVideo)
        ? this.job.originalVideo
        : path.join(__dirname, '..', this.job.originalVideo);
      const outputFilename = `output_${this.jobId}_${Date.now()}.mp4`;
      const outputPath = path.join(__dirname, '..', 'outputs', outputFilename);
  
      const outputDir = path.dirname(outputPath);
      if (!fs.existsSync(outputDir)) {
        fs.mkdirSync(outputDir, { recursive: true });
      }

      let command = ffmpeg(inputPath);
      const complexFilter = [];
      let videoStream = '0:v';
      let overlayStreamIndex = 1;

      this.job.overlays.forEach((overlay) => {
        const enableExpr = `between(t,${overlay.startTime},${overlay.endTime})`;

        if (overlay.type === 'text') {
          const x = overlay.x ? `(main_w*${Number(overlay.x)}/100)` : '(main_w-text_w)/2';
          const y = overlay.y ? `(main_h*${Number(overlay.y)}/100)` : '(main_h-text_h)/2';
          const escapedText = overlay.content.replace(/'/g, `'\\''`);
          complexFilter.push(
            `[${videoStream}]drawtext=fontfile=${process.env.FONT_FILE || '/System/Library/Fonts/Supplemental/Arial.ttf'}:text='${escapedText}':fontsize=${overlay.fontSize || 24}:fontcolor='${overlay.fontColor || 'white'}':x=${x}:y=${y}:box=1:boxcolor=black@0.5:boxborderw=5:enable='${enableExpr}'[${videoStream}]`
          );
        } else if (overlay.type === 'image' || overlay.type === 'video') {
          const overlayPath = path.isAbsolute(overlay.content)
            ? overlay.content
            : path.join(__dirname, '..', overlay.content);
          command.input(overlayPath);
          
          const x = `(main_w*${Number(overlay.x) || 0}/100)`;
          const y = `(main_h*${Number(overlay.y) || 0}/100)`;
          
          const newVideoStream = `v${overlayStreamIndex}`;
          complexFilter.push(
            `[${videoStream}][${overlayStreamIndex}:v]overlay=${x}:${y}:enable='${enableExpr}'[${newVideoStream}]`
          );
          videoStream = newVideoStream;
          overlayStreamIndex++;
        }
      });

      if (complexFilter.length > 0) {
        command.complexFilter(complexFilter, videoStream);
      }

      command
        .size('1280x720')
        .videoCodec('libx264')
        .outputOptions([
          '-pix_fmt yuv420p',
          '-movflags +faststart'
        ])
        .audioCodec('copy');

      return new Promise((resolve, reject) => {
        command
          .on('start', (commandLine) => {
            console.log('Spawned Ffmpeg with command: ' + commandLine);
          })
          .on('progress', (progress) => {
            const raw = progress && typeof progress.percent === 'number' ? progress.percent : null;
            if (raw !== null && isFinite(raw)) {
              const percent = Math.max(0, Math.min(90, Math.round(raw)));
              Job.findOneAndUpdate(
                { jobId: this.jobId },
                { progress: percent, updatedAt: Date.now() }
              ).catch(console.error);
            }
          })
          .on('stderr', (stderrLine) => {
            console.error('FFmpeg stderr:', stderrLine);
          })
          .on('end', async () => {
            await Job.findOneAndUpdate(
              { jobId: this.jobId },
              {
                status: 'completed',
                progress: 100,
                outputVideo: `/outputs/${outputFilename}`,
                updatedAt: Date.now()
              }
            );
            resolve(outputPath);
          })
          .on('error', async (err, stdout, stderr) => {
            console.error('FFmpeg error:', err.message);
            console.error('FFmpeg stderr output:', stderr);
            
            await Job.findOneAndUpdate(
              { jobId: this.jobId },
              {
                status: 'failed',
                error: err.message,
                updatedAt: Date.now()
              }
            );
            reject(err);
          })
          .save(outputPath);
      });
    } catch (error) {
      console.error('Processing error:', error);
      await Job.findOneAndUpdate(
        { jobId: this.jobId },
        {
          status: 'failed',
          error: error.message,
          updatedAt: Date.now()
        }
      );
      throw error;
    }
  }
}

module.exports = FFmpegProcessor;