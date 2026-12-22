#import <AVFoundation/AVFoundation.h>

// Один сеанс на процесс. Только последовательная очередь обращается к буферу.
@interface MicSink : NSObject <AVCaptureAudioDataOutputSampleBufferDelegate>
@property(nonatomic, strong) NSMutableData *pcm;
@property(nonatomic) BOOL failed;
@end

@implementation MicSink
- (void)captureOutput:(AVCaptureOutput *)output
 didOutputSampleBuffer:(CMSampleBufferRef)sample
        fromConnection:(AVCaptureConnection *)connection {
    const AudioStreamBasicDescription *fmt = CMAudioFormatDescriptionGetStreamBasicDescription(
        CMSampleBufferGetFormatDescription(sample));
    CMBlockBufferRef block = CMSampleBufferGetDataBuffer(sample);
    if (!block || !fmt || fmt->mFormatID != kAudioFormatLinearPCM ||
        fmt->mSampleRate != 16000 || fmt->mChannelsPerFrame != 1 || fmt->mBitsPerChannel != 16 ||
        (fmt->mFormatFlags & (kAudioFormatFlagIsFloat | kAudioFormatFlagIsBigEndian)) ||
        !(fmt->mFormatFlags & kAudioFormatFlagIsSignedInteger)) {
        self.failed = YES;
        return;
    }
    NSUInteger offset = self.pcm.length;
    size_t count = CMBlockBufferGetDataLength(block);
    if (offset + count > 32000 * 30 || count % 2) {
        self.failed = YES;
        return;
    }
    [self.pcm increaseLengthBy:count];
    if (CMBlockBufferCopyDataBytes(block, 0, count, (uint8_t *)self.pcm.mutableBytes + offset)) {
        self.failed = YES;
    }
}
@end

static AVCaptureSession *capture;
static MicSink *sink;
static dispatch_queue_t queue;

int mic_start(void) {
    @autoreleasepool {
        if ([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio] == AVAuthorizationStatusNotDetermined) {
            dispatch_semaphore_t ready = dispatch_semaphore_create(0);
            [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio completionHandler:^(BOOL granted) {
                dispatch_semaphore_signal(ready);
            }];
            dispatch_semaphore_wait(ready, dispatch_time(DISPATCH_TIME_NOW, 60 * NSEC_PER_SEC));
        }
        if ([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio] != AVAuthorizationStatusAuthorized) return 1;
        AVCaptureDevice *device = [AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeAudio];
        if (!device) return 2;
        AVCaptureDeviceInput *input = [AVCaptureDeviceInput deviceInputWithDevice:device error:NULL];
        capture = [AVCaptureSession new];
        if (!input || ![capture canAddInput:input]) return 2;
        [capture addInput:input];
        AVCaptureAudioDataOutput *audio = [AVCaptureAudioDataOutput new];
        if (![capture canAddOutput:audio]) return 2;
        [capture addOutput:audio];
        audio.audioSettings = @{
            AVFormatIDKey: @(kAudioFormatLinearPCM), AVSampleRateKey: @16000,
            AVNumberOfChannelsKey: @1, AVLinearPCMBitDepthKey: @16,
            AVLinearPCMIsFloatKey: @NO, AVLinearPCMIsBigEndianKey: @NO,
            AVLinearPCMIsNonInterleaved: @NO,
            AVSampleRateConverterAudioQualityKey: @(AVAudioQualityMax)
        };
        queue = dispatch_queue_create("local.opencode.tinyasr.capture", DISPATCH_QUEUE_SERIAL);
        sink = [MicSink new];
        sink.pcm = [NSMutableData data];
        [audio setSampleBufferDelegate:sink queue:queue];
        [capture startRunning];
        return capture.isRunning ? 0 : 2;
    }
}

void mic_stop(void) {
    @autoreleasepool {
        [capture stopRunning];
        capture = nil;
    }
}

int mic_read(uint8_t *buffer, size_t capacity) {
    @autoreleasepool {
        __block int result = 0;
        dispatch_sync(queue, ^{
            if (sink.failed) { result = -1; return; }
            size_t n = MIN(sink.pcm.length, capacity);
            if (!n) return;
            [sink.pcm getBytes:buffer length:n];
            [sink.pcm replaceBytesInRange:NSMakeRange(0, n) withBytes:NULL length:0];
            result = (int)n;
        });
        return result;
    }
}
