#ifndef MOTIF_MOTION_H
#define MOTIF_MOTION_H

enum { MotifTileSize = 96, MotifGrid = 8, MotifFeatureSize = MotifGrid * MotifGrid * MotifTileSize };

typedef struct {
    float start;
    float end;
    float score;
} MotifMatch;

// All times are in sampled frames. Both feature arrays contain row-major unit vectors.
float motif_variation(const float *features, int count, double from, double to);
// Returns the number of matches, or a negative value on cancellation or failure.
int motif_find(const float *reference, int count, double from, double to, const float *target, int frames,
               double duration, int sameVideo, MotifMatch *matches, int capacity, int (*cancel)(void *),
               void *context);
#endif
