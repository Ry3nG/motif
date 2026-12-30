#ifndef MOTIF_MOTION_H
#define MOTIF_MOTION_H

enum { MotifTileSize = 96, MotifGrid = 8, MotifFeatureSize = MotifGrid * MotifGrid * MotifTileSize };

typedef struct {
    float start;
    float end;
    float score;
} MotifMatch;

// A proposal must stand on its own before it can seed a longer run.
enum { MotifCrossFile, MotifWithinFile, MotifCheckProposal, MotifExactRange };

// All times are in sampled frames. Both feature arrays contain row-major unit vectors.
float motif_variation(const float *features, int count, double from, double to);
// Returns the number of matches, or a negative value on cancellation or failure.
int motif_find(const float *reference, int count, double from, double to, const float *target, int frames,
               double duration, int mode, MotifMatch *matches, int capacity, int (*cancel)(void *),
               void *context);

// Sampled at equal fractions of the first interval. Each value gives the
// corresponding fraction of the second. A zero return preserves linear playback.
enum { MotifPhaseCount = 33 };
int motif_align(const float *first, int firstCount, double firstStart, double firstEnd, const float *second,
                int secondCount, double secondStart, double secondEnd, float *map);

// Discover a representative interval in one video without a reference.
// Return 1 and two frame offsets, 0 for insufficient evidence, or a negative error.
int motif_discover(const float *features, int count, double duration, float *range, int (*cancel)(void *),
                   void *context);
void motif_compare(const float *x, int rows, const float *y, int cols, int width, float *out);

// Single-attempt recordings can also be matched across a workspace.
enum { MotifTransfer = 1, MotifExcursion = 2 };
int motif_take(const float *x, int n, double duration, float *range);
float motif_link(const float *x, int n, double from, double to, const float *y, int m, double duration,
                 float *candidate);
#endif
