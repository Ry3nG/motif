// Shared by the native and WebAssembly builds. The matcher sees only sampled RGB features.
// A template holds the selected motion and a little context. We evaluate candidate windows
// at several speeds, compare time order, then consolidate overlapping peaks into clips.
#include "Motion.h"
#include <math.h>
#include <stdlib.h>
#include <string.h>

#ifdef __APPLE__
#include <Accelerate/Accelerate.h>
#elif defined(__wasm_simd128__)
#include <wasm_simd128.h>
#endif

// Ten samples describe the action. The six on either side describe how it starts and ends.
enum {
    Side = MotifGrid,
    Tiles = Side * Side,
    D = MotifTileSize,
    Width = Tiles * D,
    Core = 10,
    Pad = 6,
    Phases = Core + 2 * Pad,
    Objects = 4 * Tiles
};
static const int checkpoints[] = {4, 7, 14, 17};
static const double scales[] = {.42, .50,  .56,  .62,  .70,  .78,  .86,  .93,
                                1,   1.08, 1.17, 1.28, 1.40, 1.55, 1.70, 1.9};
enum { Scales = sizeof(scales) / sizeof(*scales) };

static float unit(float x) { return fminf(1, fmaxf(0, x)); }
static int smaller(int a, int b) { return a < b ? a : b; }

static float dot(const float *x, const float *y, int length) {
#ifdef __APPLE__
    return cblas_sdot(length, x, 1, y, 1);
#elif defined(__wasm_simd128__)
    v128_t a = wasm_f32x4_splat(0), b = a;
    for (int i = 0; i < length; i += 8) {
        a = wasm_f32x4_add(a, wasm_f32x4_mul(wasm_v128_load(x + i), wasm_v128_load(y + i)));
        b = wasm_f32x4_add(b, wasm_f32x4_mul(wasm_v128_load(x + i + 4), wasm_v128_load(y + i + 4)));
    }
    a = wasm_f32x4_add(a, b);
    return wasm_f32x4_extract_lane(a, 0) + wasm_f32x4_extract_lane(a, 1) + wasm_f32x4_extract_lane(a, 2) +
           wasm_f32x4_extract_lane(a, 3);
#else
    float result = 0;
    for (int i = 0; i < length; ++i)
        result += x[i] * y[i];
    return result;
#endif
}

void motif_compare(const float *x, int rows, const float *y, int cols, int width, float *out) {
#ifdef __APPLE__
    cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans, rows, cols, width, 1, x, width, y, width, 0, out,
                cols);
#else
    for (int i = 0; i < rows; i++)
        for (int j = 0; j < cols; j++)
            out[i * cols + j] = dot(x + i * width, y + j * width, width);
#endif
}

typedef struct {
    float x, y;
} Vec;
static float length2(Vec v) { return v.x * v.x + v.y * v.y; }
static float inner(Vec a, Vec b) { return a.x * b.x + a.y * b.y; }

// Integrate motion once. A window of any duration can then sample it at constant cost.
typedef struct {
    double x, y, dx, dy, energy, root;
} Integral;

static Integral *integrate(const float *data, int count) {
    Integral *path = calloc(count, sizeof(*path));
    if (!path)
        return NULL;
    for (int i = 1; i < count; i++) {
        const float *a = data + (i - 1) * Width, *b = a + Width;
        float x = 0, y = 0, vx = 0, vy = 0, energy = 0;
        for (int cell = 0; cell < Tiles; cell++) {
            int u = cell % Side, v = cell / Side;
            int left = (cell - (u != 0)) * D, right = (cell + (u != Side - 1)) * D;
            int top = (cell - (v != 0) * Side) * D, bottom = (cell + (v != Side - 1) * Side) * D;
            float change = 0, dx = 0, dy = 0;
            for (int k = 0; k < D; k++) {
                // Project temporal change onto the horizontal and vertical feature gradients.
                float diff = a[cell * D + k] - b[cell * D + k];
                change += diff * diff;
                dx += diff * ((a[right + k] + b[right + k]) - (a[left + k] + b[left + k]));
                dy += diff * ((a[bottom + k] + b[bottom + k]) - (a[top + k] + b[top + k]));
            }
            x += change * (u - 3.5f);
            y += change * (v - 3.5f);
            energy += change;
            vx += dx;
            vy += dy;
        }
        Integral p = path[i - 1];
        path[i] = (Integral){
            p.x + x / fmaxf(.002f, energy), p.y + y / fmaxf(.002f, energy), p.dx + vx * .5, p.dy + vy * .5,
            p.energy + energy * .5,         p.root + sqrtf(energy * .5f)};
    }
    return path;
}

typedef struct {
    int lo, hi;
    float f;
} Tap;

static Tap tap(double time, int n) {
    if (time <= 0)
        return (Tap){0, 0, 0};
    if (time >= n - 1)
        return (Tap){n - 1, n - 1, 0};
    return (Tap){(int)time, (int)time + 1, (float)(time - (int)time)};
}

static int nearest(Tap t) { return t.f >= .499999f ? t.hi : t.lo; }

static Integral readPath(const Integral *data, Tap t) {
    Integral a = data[t.lo], b = data[t.hi];
    return (Integral){a.x + t.f * (b.x - a.x),
                      a.y + t.f * (b.y - a.y),
                      a.dx + t.f * (b.dx - a.dx),
                      a.dy + t.f * (b.dy - a.dy),
                      a.energy + t.f * (b.energy - a.energy),
                      a.root + t.f * (b.root - a.root)};
}

typedef struct {
    Tap taps[Phases];
    float variance[Phases];
    Vec position[Phases], velocity[Phases];
    float spread;
} Window;

static void sample(Window *w, const Integral *path, int n, double start, double length) {
    double edge = start - Pad * length / Core - .5;
    Integral prev = readPath(path, tap(edge, n)), first = prev;
    for (int i = 0; i < Phases; i++) {
        double next = edge + (i + 1) * length / Core;
        Integral cur = readPath(path, tap(next, n));
        w->position[i] = (Vec){cur.x - prev.x, cur.y - prev.y};
        w->velocity[i] = (Vec){cur.dx - prev.dx, cur.dy - prev.dy};
        if (i == Pad - 1)
            first = cur;
        if (i == Pad + Core - 1) {
            double extent = fmin(n - 1, next) - fmax(0, start - .5);
            w->spread =
                (float)((cur.root - first.root) / sqrt(fmax(1e-8, extent * (cur.energy - first.energy))));
        }
        Tap t = tap(edge + (i + .5) * length / Core, n);
        w->taps[i] = t;
        w->variance[i] = t.f * (1 - t.f) * (path[t.hi].energy - path[t.lo].energy) / Tiles;
        prev = cur;
    }
}

// The least well matched tiles reveal small missing objects even if a large
// arm follows the same path. Retain just the tail of the distance distribution.
typedef struct {
    float values[8];
} Tail;

static void include(Tail *top, float x) {
    if (x <= top->values[0])
        return;
    int j = 0;
    while (j < 7 && top->values[j + 1] < x) {
        top->values[j] = top->values[j + 1];
        j++;
    }
    top->values[j] = x;
}

static float mean(Tail top) {
    float sum = 0;
    for (int i = 0; i < 8; i++)
        sum += top.values[i];
    return sum / 8;
}

typedef struct {
    float distance[Objects];
    Tail extra;
} Coverage;

static void nearestTiles(const float *example, const float *frames, int n, Coverage *out, float *scratch) {
    motif_compare(example, Objects, frames, n * Tiles, D, scratch);
    for (int j = 0; j < n; j++) {
        float inverse[Tiles];
        for (int k = 0; k < Tiles; k++)
            inverse[k] = -1;
        for (int i = 0; i < Objects; i++) {
            const float *row = scratch + (i * n + j) * Tiles;
            float best = -1;
            for (int k = 0; k < Tiles; k++) {
                if (row[k] > best)
                    best = row[k];
                if (row[k] > inverse[k])
                    inverse[k] = row[k];
            }
            out[j].distance[i] = 1 - best;
        }
        out[j].extra = (Tail){0};
        for (int k = 0; k < Tiles; k++)
            include(&out[j].extra, 1 - inverse[k]);
    }
}

static float appearance(const Coverage *coverage, const Window *w) {
    const float *r[4];
    Tail missing = {0}, extra = {0};
    for (int i = 0; i < 4; i++) {
        const Coverage *row = coverage + nearest(w->taps[checkpoints[i]]);
        r[i] = row->distance;
        for (int j = 0; j < 8; j++)
            include(&extra, row->extra.values[j]);
    }
    for (int i = 0; i < Objects; i++)
        include(&missing, fminf(fminf(r[0][i], r[1][i]), fminf(r[2][i], r[3][i])));
    return 16 - 25 * unit((mean(missing) - .185f) / .060f) - 15 * unit((mean(extra) - .38f) / .095f);
}

typedef struct {
    const float *video;
    int count;
    Integral *path;
    float *similarity;
    Coverage *objects;
    float *first, *last, **byLag;
    int failed;
} Timeline;

typedef struct {
    Window w;
    float distance[Phases][Phases];
    float directional;
    const float *reference;
    int count;
    float tolerance[Objects];
} Template;

static inline float separation(const float *a, const float *b) {
    return fmaxf(0, 1 - dot(a, b, Width) / Tiles);
}

// A scale uses just a few temporal offsets. Never materialize the full n-by-n matrix.
static inline float frameDistance(Timeline *t, int a, int b) {
    if (a == b)
        return 0;
    if (!a)
        return t->first[b];
    if (b == t->count - 1)
        return t->last[a];
    int lag = b - a;
    float *row = t->byLag[lag];
    if (!row) {
        row = t->byLag[lag] = malloc((t->count - lag) * sizeof(float));
        if (!row) {
            t->failed = 1;
            return 0;
        }
        const float *p = t->video;
        for (int i = 0; i < t->count - lag; i++, p += Width)
            row[i] = separation(p, p + lag * Width);
    }
    return row[a];
}

static float distance(Timeline *t, const Window *w, int i, int j) {
    Tap a = w->taps[i], b = w->taps[j];
    // The phase samples may straddle the same pair of frames.
    if (a.lo == b.lo) {
        float delta = b.f - a.f;
        return delta * delta * frameDistance(t, a.lo, b.hi);
    }
    float x = frameDistance(t, a.lo, b.lo), y = frameDistance(t, a.hi, b.lo);
    x += b.f * (frameDistance(t, a.lo, b.hi) - x);
    y += b.f * (frameDistance(t, a.hi, b.hi) - y);
    return fmaxf(0, x + a.f * (y - x) - w->variance[i] - w->variance[j]);
}

static const int innerLags[] = {1, 3, 5, 8, 0}, outerLags[] = {2, 5, 9, 14, 19, 0};

static float directionWeight(const Template *q) {
    // A cyclic action can look just as good backwards. Use the example's
    // correlation with its own reversal to decide how much to trust order.
    float energy = 0, sym = 0;
    int edges = 0;
    for (int i = Pad; i < Pad + Core; i++) {
        for (int k = 0; innerLags[k] && i + innerLags[k] < Pad + Core; k++) {
            int j = i + innerLags[k], a = Phases - 1 - i, b = Phases - 1 - j;
            energy += q->distance[i][j];
            edges++;
            sym += q->distance[a][j] + q->distance[b][i] - q->distance[a][i] - q->distance[b][j];
        }
    }
    float agreement = sym / fmaxf(.00001f, 2 * energy);
    return 1 - unit(unit((agreement + .3f) / .5f) + unit((.04f - energy / edges) / .015f));
}

static int prepare(Template *q, Timeline *t, const float *reference, int count, double start, double length,
                   int (*cancel)(void *), void *context) {
    int n = t->count;
    Integral *path = integrate(reference, count);
    if (!path)
        return -1;
    sample(&q->w, path, count, start, length);
    free(path);
    t->path = integrate(t->video, n);
    t->similarity = malloc(Phases * n * sizeof(float));
    t->objects = malloc(n * sizeof(Coverage));
    t->byLag = calloc(n, sizeof(float *));
    t->first = malloc(n * sizeof(float));
    t->last = malloc(n * sizeof(float));
    if (!t->path || !t->similarity || !t->objects || !t->byLag || !t->first || !t->last)
        return -1;
    for (int i = 0; i < n; i++) {
        const float *p = t->video + i * Width;
        t->first[i] = separation(t->video, p);
        t->last[i] = separation(p, t->video + (n - 1) * Width);
    }
    float *frames = malloc(Phases * Width * sizeof(float));
    if (!frames)
        return -1;
    for (int i = 0; i < Phases; i++) {
        Tap a = q->w.taps[i];
        const float *x = reference + a.lo * Width, *y = reference + a.hi * Width;
        for (int k = 0; k < Width; k++)
            frames[i * Width + k] = x[k] + a.f * (y[k] - x[k]);
    }
    motif_compare(frames, Phases, t->video, n, Width, t->similarity);
    for (int i = 0; i < Phases * n; i++)
        t->similarity[i] /= Tiles;
    for (int i = 0; i < Phases; i++)
        for (int j = 0; j < Phases; j++)
            q->distance[i][j] = fmaxf(0, separation(frames + i * Width, frames + j * Width) -
                                             q->w.variance[i] - q->w.variance[j]);
    q->directional = directionWeight(q);
    // Four checkpoints fit in the same scratch space.
    for (int i = 0; i < 4; i++) {
        int k = nearest(q->w.taps[checkpoints[i]]);
        memcpy(frames + i * Width, reference + k * Width, Width * sizeof(float));
    }
    enum { Chunk = 32 };
    float *scratch = malloc(Chunk * Objects * Tiles * sizeof(float));
    if (!scratch) {
        free(frames);
        return -1;
    }
    Coverage baseline[4];
    nearestTiles(frames, frames, 4, baseline, scratch);
    for (int i = 0; i < Objects; i++) {
        float loss = 0;
        for (int j = 0; j < 4; j++)
            loss = fmaxf(loss, baseline[j].distance[i]);
        // Discount appearance changes already present within the example.
        q->tolerance[i] = .8f * loss;
    }
    int status = 0;
    for (int first = 0; first < n; first += Chunk) {
        if (cancel && cancel(context)) {
            status = -2;
            break;
        }
        int size = smaller(Chunk, n - first);
        Coverage *out = t->objects + first;
        nearestTiles(frames, t->video + first * Width, size, out, scratch);
        for (int i = 0; i < size; i++)
            for (int k = 0; k < Objects; k++)
                out[i].distance[k] -= q->tolerance[k];
    }
    free(scratch);
    free(frames);
    return status;
}

typedef struct {
    float angle, shape, direction, position, queryEnergy, videoEnergy;
} Agreement;

static float correlation(float xy, float xx, float yy) {
    return fmaxf(-1, fminf(1, xy / sqrtf(fmaxf(1e-12f, xx * yy))));
}

static float similarity(const Timeline *t, int i, Tap at) {
    const float *row = t->similarity + i * t->count;
    return row[at.lo] + at.f * (row[at.hi] - row[at.lo]);
}

// The change from i to j is measured independently of the background.
// Compare displacement, the rhythm of change, and the path of the moving region.
static void evaluate(Timeline *t, const Window *w, const Template *q, int pad, Agreement out[2]) {
    int from = Pad - pad, until = Phases - from, edges = 0;
    const int *gaps = pad ? outerLags : innerLags;
    float target = 0, tt = 0, qq = 0, source = 0;
    float angle[2] = {0}, link[2] = {0};
    for (int i = from; i < until; i++) {
        for (int k = 0; gaps[k] && i + gaps[k] < until; k++) {
            int j = i + gaps[k];
            float d = distance(t, w, i, j), u = q->distance[i][j];
            edges++;
            target += d;
            tt += d * d;
            source += u;
            qq += u * u;
            for (int r = 0; r < 2; r++) {
                int a = r ? Phases - 1 - i : i, b = r ? Phases - 1 - j : j;
                Tap x = w->taps[i], y = w->taps[j];
                angle[r] +=
                    similarity(t, a, x) + similarity(t, b, y) - similarity(t, a, y) - similarity(t, b, x);
                link[r] += d * q->distance[a][b];
            }
        }
    }
    for (int r = 0; r < 2; r++) {
        float match = 0, va = 0, vb = 0, align = 0, pa = 0, pb = 0;
        Vec ca = {0}, cb = {0};
        for (int i = from; i < until; i++) {
            int j = r ? Phases - 1 - i : i;
            Vec a = q->w.velocity[j], b = w->velocity[i];
            va += length2(a);
            vb += length2(b);
            match += inner(a, b);
            a = q->w.position[j];
            b = w->position[i];
            align += inner(a, b);
            pa += length2(a);
            pb += length2(b);
            ca.x += a.x;
            ca.y += a.y;
            cb.x += b.x;
            cb.y += b.y;
        }
        float n = until - from;
        out[r] = (Agreement){
            .angle = angle[r] / (2 * sqrtf(fmaxf(.0000000001f * edges * edges, source * target))),
            .shape = correlation(link[r] - source * target / edges, fmaxf(0, qq - source * source / edges),
                                 fmaxf(0, tt - target * target / edges)),
            .direction = correlation(r ? -match : match, va, vb),
            .position = correlation(align - inner(ca, cb) / n, fmaxf(0, pa - length2(ca) / n),
                                    fmaxf(0, pb - length2(cb) / n)),
            .queryEnergy = source / edges,
            .videoEnergy = target / edges};
    }
}

// Candidate offsets use integer half-frame units. Reported ranges use frame units.
typedef struct {
    int start, length;
    float score, opposite, axis;
} Candidate;
typedef struct {
    float forward, reverse;
} Peak;

// A reversed transfer can have the same speed curve and the same objects.
// Compare net displacement across the whole gesture, allowing one phase of endpoint jitter.
static float opposite(const Window *a, const Window *b) {
    Vec u[2] = {0}, v[2] = {0};
    for (int k = 0; k < 2; k++) {
        for (int i = k; i < k + Phases - 1; i++) {
            u[k].x += a->velocity[i].x;
            u[k].y += a->velocity[i].y;
            v[k].x += b->velocity[i].x;
            v[k].y += b->velocity[i].y;
        }
    }
    float cs = correlation(inner(u[0], v[0]) + inner(u[1], v[1]), length2(u[0]) + length2(u[1]),
                           length2(v[0]) + length2(v[1]));
    return 16 * unit((-.2f - cs) / .8f);
}

// Calibrate evidence from appearance and motion on a common ranking scale.
// The reverse direction uses the same features and weights.
static Peak score(const Template *q, Timeline *t, const Window *w, float speed, float *axis) {
    Agreement body[2], scene[2];
    evaluate(t, w, q, 0, body);
    evaluate(t, w, q, Pad, scene);
    *axis = body[0].angle;
    float coverage = appearance(t->objects, w);
    float amplitude = 2 * sqrtf(body[0].queryEnergy * body[0].videoEnergy) /
                      fmaxf(.0001f, body[0].queryEnergy + body[0].videoEnergy);
    float totalChange = fmaxf(.05f, scene[0].queryEnergy + scene[0].videoEnergy);
    float base =
        coverage - 7 * speed - 25 * unit((.78f - amplitude) / .38f) - 60 * unit((.58f - w->spread) / .38f);
    float value[2];
    for (int r = 0; r < 2; r++) {
        Agreement c = body[r], z = scene[r];
        float dist = 0;
        for (int i = Pad; i < Pad + Core; i++) {
            int j = r ? Phases - 1 - i : i;
            dist += 1 - similarity(t, j, w->taps[i]) - q->w.variance[j] - w->variance[i];
        }
        dist = fmaxf(0, dist / Core);
        // Neighboring actions may differ, so a strong match inside the selection can stand alone.
        float context =
            10 * c.angle + 20 * z.angle + 10 * c.shape + 20 * z.shape + 15 * z.position + 5 * z.direction - 3;
        float action =
            20 * c.angle + 10 * z.angle + 15 * c.shape + 5 * z.shape + 20 * c.direction + 5 * z.direction - 8;
        float evidence = .65f * fmaxf(c.angle, z.angle) + .35f * fmaxf(c.direction, z.direction);
        value[r] = base - 16 * unit(1 - 5 * evidence) + fmaxf(context, action) + 22 * expf(-6 * dist) -
                   20 * unit((dist / totalChange - 1.02f) / .85f);
    }
    return (Peak){value[0], value[1]};
}

static float overlap(float a, float b, float x, float y) {
    return fmaxf(0, fminf(b, y) - fmaxf(a, x)) / fminf(b - a, y - x);
}

static int order(const void *a, const void *b) {
    const Candidate *x = a, *y = b;
    if (x->score != y->score)
        return x->score > y->score ? -1 : 1;
    if (x->length != y->length)
        return x->length - y->length;
    return x->start - y->start;
}

// Sliding maxima for both temporal directions. Each center enters and leaves each queue once.
static int neighbors(const Peak *peaks, Peak *out, int size, int radius) {
    int *queue = malloc(size * sizeof(int));
    if (!queue)
        return -1;
    for (int r = 0; r < 2; r++) {
        int head = 0, end = 0, right = 0;
        for (int i = 0; i < size; i++) {
            while (head < end && queue[head] < i - radius)
                head++;
            while (right < size && right <= i + radius) {
                float v = r ? peaks[right].reverse : peaks[right].forward;
                while (head < end) {
                    Peak last = peaks[queue[end - 1]];
                    if ((r ? last.reverse : last.forward) > v)
                        break;
                    end--;
                }
                queue[end++] = right++;
            }
            Peak p = peaks[queue[head]];
            if (r)
                out[i].reverse = p.reverse;
            else
                out[i].forward = p.forward;
        }
    }
    free(queue);
    return 0;
}

typedef struct {
    int first, count;
} Range;

// Align each boundary to the local sequence of poses. When the two views
// differ strongly, prefer the region agreed on by neighboring windows.
static double alignEdge(const Timeline *t, double left, double right, int phase) {
    double length = right - left, radius = fmin(6, .2 * length);
    double edge = phase == Pad ? left : right, trim = phase == Pad ? .06 : -.06;
    int steps = (int)ceil(radius);
    double closest = INFINITY, sum = 0, offset = 0;
    for (int i = -steps; i <= steps; i++) {
        double dist = 0;
        for (int j = phase - 3; j < phase + 3; j++) {
            double time = left + length * (j - Pad + .5) / Core - .5 + i;
            dist += 1 - similarity(t, j, tap(time, t->count));
        }
        dist /= 6;
        closest = fmin(closest, dist);
        double weight = exp(-dist / .005 - 2 * i * i / (radius * radius));
        sum += weight;
        offset += weight * i;
    }
    float trust = unit((.16 - closest) / .08);
    return edge + (1 - trust) * length * trim + trust * offset / fmax(1e-200, sum);
}

static MotifMatch refine(const Timeline *t, Candidate best, const Candidate *all, const Range *ranges,
                         int levels, int stride, double duration) {
    double a = best.start * .5, b = fmin(duration, a + best.length * .5);
    double sum = 0, left = 0, right = 0;
    // Estimate boundaries from the nearby high-scoring windows at all scales.
    for (int i = 0; i < levels; i++) {
        const Candidate *row = all + ranges[i].first;
        int begin = (best.start - row[0].length) / stride;
        for (int j = begin > 0 ? begin : 0; j < ranges[i].count; j++) {
            Candidate c = row[j];
            double x = c.start * .5;
            if (x >= b)
                break;
            if (c.score <= best.score - 16)
                continue;
            double y = fmin(duration, x + c.length * .5);
            double iou = (fmin(b, y) - fmax(a, x)) / (fmax(b, y) - fmin(a, x));
            if (iou < .45)
                continue;
            double w = iou * exp(fmin(1, (c.score - best.score) / 4));
            sum += w;
            left += w * x;
            right += w * y;
        }
    }
    double l = left / sum, h = right / sum;
    double start = fmax(0, alignEdge(t, l, h, Pad));
    double end = fmin(duration, alignEdge(t, l, h, Pad + Core));
    float display = best.score > 80 ? 80 + .5f * (best.score - 80) : best.score;
    return (MotifMatch){start, end, fmaxf(0, fminf(100, display))};
}

// When two distinct movements already match, a return between them can
// resemble the example in reverse. Relax that penalty only in the local run.
static float competition(float score, Peak neighbor) {
    return 2.5f * fmaxf(0, 1 + neighbor.reverse - score) + .65f * fmaxf(0, neighbor.forward - score - 4);
}

static void recurrence(Peak *centers, const Peak *rivals, int size, double length, double from, double to,
                       int same, float direction, float *weight) {
    // Each center bin spans a quarter-frame. Count only high-confidence movements,
    // excluding the example itself. The estimate is local to six example lengths.
    for (int i = 0; i < size; i++) {
        float v = centers[i].forward;
        int inExample = same && i >= 4 * from && i <= 4 * to;
        centers[i].forward = (!inExample && v >= 54.5f && v - direction * competition(v, rivals[i]) >= 54.5f);
    }
    int radius = (int)(24 * length), first = 0, last = -1, scan = 0;
    for (int i = 0; i < size; i++) {
        while (scan < size && scan <= i + radius) {
            if (centers[scan].forward)
                last = scan;
            scan++;
        }
        while (first <= last && (first < i - radius || !centers[first].forward))
            first++;
        weight[i] = last - first >= 4.4 * length ? .15f : 1.f;
    }
}

// Find the most sustained change between the opening and closing poses.
// Evaluate the time of the change relative to the example, allowing uneven pace.
static float centerOfChange(const float *p, int count) {
    float mean = 0;
    for (int i = 0; i < count; i++)
        mean += p[i] / count;
    float sum = 0, total = 0, center = 0;
    for (int i = 0; i + 1 < count; i++) {
        sum += mean - p[i];
        float v = fmaxf(0, sum);
        float w = v * v * v * v * v;
        total += w;
        center += w * (i + 1);
    }
    return total > 1.e-7f ? (center / total - 1) / Core : .5f;
}
static void alignTransition(const Template *q, const Timeline *t, MotifMatch *clip) {
    enum { count = Core + 2 };
    const int left = checkpoints[0], right = checkpoints[3];
    float duration = clip->end - clip->start, span = q->distance[left][right];
    if (q->directional < .4f || span < 0.095f || duration < 8)
        return;
    float a[count], b[count];
    for (int i = 0; i < count; i++) {
        int j = Pad - 1 + i;
        Tap tt = tap(clip->start + duration * (i - 1 + .5) / Core - .5, t->count);
        a[i] = q->distance[left][j] - q->distance[right][j];
        b[i] = similarity(t, right, tt) - similarity(t, left, tt);
    }
    float amplitude = a[count - 1] + a[count - 2] - a[0] - a[1];
    float strength = b[count - 1] + b[count - 2] - b[0] - b[1];
    if (amplitude < 3 * span || strength < .25 * span || strength > amplitude * .8f)
        return;
    float shift = centerOfChange(b, count) - centerOfChange(a, count);
    float trim = fminf(0.27f, fmaxf(0, 3.0f * (fabsf(shift) - 0.035f)));
    if (shift > 0)
        clip->start += trim * duration;
    else
        clip->end -= trim * duration;
}
// Compare the selected motion in a fixed view after the time boundaries have settled.
// Per-tile means cancel the static background. Covariance measures whether the
// same regions move together, even when illumination changes.
typedef struct {
    float agreement, motion, distance;
} Alignment;
static Alignment alignMotion(const Template *q, const Timeline *t, MotifMatch h) {
    const float *a[Core], *b[Core];
    for (int i = 0; i < Core; i++) {
        double phase = (i + .5) / Core;
        int x = nearest(q->w.taps[Pad + i]);
        int y = smaller((int)(h.start + phase * (h.end - h.start)), t->count - 1);
        a[i] = q->reference + x * Width;
        b[i] = t->video + y * Width;
    }
    float xx = 0, yy = 0, xy = 0, sumX = 0, sumY = 0, dist = 0, amount = 0, both = 0;
    for (int j = 0; j < Tiles; j++) {
        float mx[D] = {0}, my[D] = {0}, match = 0;
        for (int i = 0; i < Core; i++) {
            const float *x = a[i] + j * D, *y = b[i] + j * D;
            for (int k = 0; k < D; k++) {
                mx[k] += x[k];
                my[k] += y[k];
                match += x[k] * y[k];
            }
        }
        float u = fmaxf(.001f, 1 - dot(mx, mx, D) / (Core * Core));
        float v = fmaxf(.001f, 1 - dot(my, my, D) / (Core * Core));
        float covariance = match / Core - dot(mx, my, D) / (Core * Core);
        sumX += u;
        sumY += v;
        xx += u * u;
        yy += v * v;
        xy += u * v;
        dist += 1 - match / Core;
        amount += u * (u + v);
        both += u * 2 * covariance;
    }
    float agreement = correlation(xy - sumX * sumY / Tiles, fmaxf(0, xx - sumX * sumX / Tiles),
                                  fmaxf(0, yy - sumY * sumY / Tiles));
    return (Alignment){agreement, both / fmaxf(.0001f, amount), dist / Tiles};
}

// A region that stays unmatched throughout the clip is a stronger signal than
// one unusual patch at a single instant. Allow the object to move in the frame.
static float absent(const Template *q, const Timeline *t, MotifMatch h) {
    float best[Objects];
    double pad = .18 * (h.end - h.start);
    int lo = (int)fmax(0, h.start - pad), hi = smaller(t->count, (int)ceil(h.end + pad));
    memcpy(best, t->objects[lo].distance, sizeof best);
    for (int i = lo + 1; i < hi; i++)
        for (int j = 0; j < Objects; j++)
            best[j] = fminf(best[j], t->objects[i].distance[j]);
    float peak = 0, sum = 0;
    Tail missing = {0};
    for (int j = 0; j < Tiles; j++) {
        float local = 0;
        for (int k = j; k < Objects; k += Tiles) {
            local += best[k] + q->tolerance[k];
            include(&missing, best[k]);
        }
        peak = fmaxf(peak, local * .25f);
        sum += local;
    }
    float gap = peak - sum / Objects;
    return 30 * unit((gap - .24f) / .05f) * unit((mean(missing) - .08f) / .05f);
}

static int byScore(const void *x, const void *y) {
    const MotifMatch *a = x, *b = y;
    if (a->score != b->score)
        return a->score > b->score ? -1 : 1;
    return a->start < b->start ? -1 : (a->start > b->start ? 1 : 0);
}

// A continuous run provides evidence that a single isolated similarity
// score cannot. Check agreement between consecutive phase peaks first.
static int chronological(const void *x, const void *y) {
    const Candidate *a = x, *b = y;
    return a->start - b->start;
}
static int adjacent(const Candidate *a, const Candidate *b) {
    float shortSpan = fminf(a->length, b->length), longSpan = fmaxf(a->length, b->length);
    float delta = (2.f * (b->start - a->start) + b->length - a->length) / (a->length + b->length);
    return delta > .70f && delta < 1.45f && longSpan < 1.78f * shortSpan;
}
static int reinforce(const Candidate *all, const Range *ranges, int levels, Candidate *work, double from,
                     double to, double duration, MotifMatch *matches, int count, int capacity) {
    const float cutoff = .14f;
    int peaks = 0;
    for (int i = 0; i < levels; ++i) {
        const Candidate *row = all + ranges[i].first;
        for (int j = 0; j < ranges[i].count; ++j) {
            Candidate c = row[j];
            if (c.axis < cutoff || (j > 0 && c.axis < row[j - 1].axis) ||
                (j + 1 < ranges[i].count && c.axis <= row[j + 1].axis))
                continue;
            float a = .5f * c.start, b = fmin(duration, a + .5 * c.length);
            if (overlap(a, b, from, to) > .13f)
                continue;
            c.score = c.axis;
            work[peaks++] = c;
        }
    }
    if (peaks < 3)
        return count;
    qsort(work, peaks, sizeof(Candidate), order);
    int n = 0;
    for (int j = 0; j < peaks && n < capacity; ++j) {
        Candidate c = work[j];
        int independent = 1;
        for (int k = 0; k < n; ++k) {
            Candidate prev = work[k];
            if (overlap(c.start, c.start + c.length, prev.start, prev.start + prev.length) > .20f) {
                independent = 0;
                break;
            }
        }
        if (independent)
            work[n++] = c;
    }
    int high = 0;
    for (int i = 0; i < count; ++i)
        high += matches[i].score >= 54.5f;
    // Reconsider only when a substantial part of the run is unexplained.
    if (n < 3 || n * 4 < high * 5)
        return count;
    work[n++] = (Candidate){(int)lround(from * 2), (int)lround((to - from) * 2), 0, 0, 1};
    qsort(work, n, sizeof(Candidate), chronological);
    int links = 0, streak = 0, longest = 0;
    for (int i = 1; i < n; ++i) {
        if (adjacent(work + i - 1, work + i)) {
            ++links;
            ++streak;
            if (streak > longest)
                longest = streak;
        } else
            streak = 0;
    }
    if (links * 2 < n - 1 || longest < 2)
        return count;
    for (int i = 0; i < n; ++i) {
        Candidate c = work[i];
        if (!c.score)
            continue;
        int neighbors =
            (i > 0 && adjacent(work + i - 1, work + i)) + (i + 1 < n && adjacent(work + i, work + i + 1));
        if (!neighbors || (neighbors == 1 && c.axis < .22f))
            continue;
        float a = c.start * .5f, b = fmin(duration, a + c.length * .5f);
        if (a < from)
            b = fmin(b, from);
        else
            a = fmax(a, to);
        if (b - a < .5f)
            continue;
        int repeat = 0;
        for (int j = 0; j < count; ++j)
            if (matches[j].score >= 54.5f && overlap(a, b, matches[j].start, matches[j].end) > .20f)
                repeat = 1;
        if (repeat)
            continue;
        int written = 0;
        for (int j = 0; j < count; ++j) {
            if (overlap(a, b, matches[j].start, matches[j].end) <= .20f)
                matches[written++] = matches[j];
        }
        count = written;
        float confidence = fminf(95, 55 + (c.axis - cutoff) * 40);
        if (count < capacity)
            matches[count++] = (MotifMatch){a, b, confidence};
    }
    return count;
}

static int search(const Template *q, Timeline *t, double from, double to, double duration, int mode,
                  MotifMatch *matches, int capacity, int (*cancel)(void *), void *context) {
    const int same = mode == MotifWithinFile || mode == MotifCheckProposal;
    double base = to - from;
    // Half-frame steps reduce phase error for short, fast actions.
    int stride = base < 13 ? 1 : 2, n = t->count, total = 0, levels = 0, previous = 0;
    Range ranges[Scales];
    int lengths[Scales];
    for (int i = 0; i < Scales; i++) {
        int length = stride * (int)floor(.5 + base * scales[i] * 2 / stride);
        if (length < 5)
            length = stride == 1 ? 5 : 6;
        if (length == previous || length > 2 * n)
            continue;
        previous = length;
        int count = (2 * n - length) / stride + 1;
        lengths[levels] = length;
        ranges[levels++] = (Range){total, count};
        total += count;
    }
    if (!total)
        return 0;
    int size = 4 * n + 1, result = -1;
    Candidate *all = malloc(total * sizeof(Candidate)), *peaks = malloc((total + 1) * sizeof(Candidate));
    Peak *centers = malloc(size * sizeof(Peak)), *rivals = malloc(size * sizeof(Peak));
    float *weight = malloc(size * sizeof(float));
    if (!all || !peaks || !centers || !rivals || !weight)
        goto done;
    for (int i = 0; i < size; i++)
        centers[i] = (Peak){-INFINITY, -INFINITY};
    for (int i = 0; i < levels; i++) {
        int length = lengths[i];
        float speed = fabs(log(length * .5 / base));
        for (int j = 0; j < ranges[i].count; j++) {
            if ((j % 256) == 0 && cancel && cancel(context)) {
                result = -2;
                goto done;
            }
            int start = j * stride, center = 2 * start + length;
            Window w;
            sample(&w, t->path, n, start * .5, length * .5);
            float axis;
            Peak p = score(q, t, &w, speed, &axis);
            if (t->failed)
                goto done;
            all[ranges[i].first + j] = (Candidate){start, length, p.forward, opposite(&q->w, &w), axis};
            centers[center].forward = fmaxf(centers[center].forward, p.forward);
            centers[center].reverse = fmaxf(centers[center].reverse, p.reverse);
        }
    }
    float directional = q->directional;
    if (neighbors(centers, rivals, size, 2 * (int)floor(2.6 * base + .5)) < 0)
        goto done;
    recurrence(centers, rivals, size, base, from, to, same, directional, weight);
    for (int i = 0; i < total; i++) {
        Candidate *c = &all[i];
        int center = 2 * c->start + c->length;
        c->score -= directional * weight[center] * (competition(c->score, rivals[center]) + c->opposite);
    }
    int found = 0;
    for (int i = 0; i < levels; i++) {
        Candidate *row = all + ranges[i].first;
        for (int j = 0; j < ranges[i].count; j++) {
            Candidate c = row[j];
            if (c.score < .5f)
                continue;
            if (j > 0 && c.score < row[j - 1].score)
                continue;
            if (j + 1 < ranges[i].count && c.score <= row[j + 1].score)
                continue;
            if (same && overlap(c.start * .5, fmin(duration, (c.start + c.length) * .5), from, to) >= .16f)
                continue;
            peaks[found++] = c;
        }
    }
    qsort(peaks, found, sizeof(Candidate), order);
    result = 0;
    for (int i = 0; i < found && result < capacity; i++) {
        Candidate c = peaks[i];
        float a = c.start * .5f, b = fmin(duration, a + c.length * .5);
        int accept = 1;
        for (int j = 0; j < result; j++) {
            float x = peaks[j].start * .5f, y = fmin(duration, x + peaks[j].length * .5);
            if (overlap(a, b, x, y) >= .22f) {
                accept = 0;
                break;
            }
        }
        if (!accept)
            continue;
        MotifMatch clip = refine(t, c, all, ranges, levels, stride, duration);
        // Refinement can move an endpoint back into the user's example.
        if (same) {
            if (a < from)
                clip.end = fmin(clip.end, from);
            else
                clip.start = fmax(clip.start, to);
        }
        if (clip.end - clip.start < .5f)
            continue;
        Alignment m = alignMotion(q, t, clip);
        float view = unit((.085f - m.distance) / .045f);
        float local = 41 + 35 * m.motion + 14 * m.agreement;
        float adjusted = clip.score + .58f * view * (local - clip.score);
        // Separate recordings can share the same camera pose but show different objects.
        // Within a take the object layout can change as the same movement is repeated.
        if (!same) {
            adjusted -= 10 * unit((.60f - m.agreement) / .24f) * q->directional;
            adjusted -= absent(q, t, clip) * (1 - view);
        }
        clip.score = 100 * unit(adjusted / 100);
        if (clip.end - clip.start >= .9 * base)
            alignTransition(q, t, &clip);
        peaks[result] = c;
        matches[result++] = clip;
    }
    if (mode == MotifWithinFile && base <= 60 && duration >= base * 3 &&
        motif_variation(t->video, n, from, to) > .0015f)
        result = reinforce(all, ranges, levels, peaks, from, to, duration, matches, result, capacity);
    // A recording dominated by one excursion also has information in its
    // resting poses. It can corroborate a match when the viewpoint moves.
    if (mode == MotifCrossFile) {
        int strong = 0;
        for (int i = 0; i < result; ++i)
            strong |= matches[i].score >= 54.5f;
        if (!strong) {
            float interval[2];
            float confidence = motif_link(q->reference, q->count, from, to, t->video, n, duration, interval);
            if (confidence >= 54.5f) {
                int kept = 0;
                for (int j = 0; j < result; ++j)
                    if (overlap(interval[0], interval[1], matches[j].start, matches[j].end) <= .20f)
                        matches[kept++] = matches[j];
                result = smaller(kept, capacity - 1);
                matches[result++] = (MotifMatch){interval[0], interval[1], confidence};
            }
        }
    }
    qsort(matches, result, sizeof(MotifMatch), byScore);
    while (result > 0 && matches[result - 1].score < .5f)
        result--;
done:
    free(all);
    free(peaks);
    free(weight);
    free(centers);
    free(rivals);
    return result;
}

float motif_variation(const float *features, int count, double from, double to) {
    if (!features || count < 1 || count > 20000 || !(from >= 0 && to <= count + .001 && to > from))
        return 0;
    int offsets[Core];
    for (int i = 0; i < Core; i++)
        offsets[i] = nearest(tap(from + (to - from) * (i + .5) / Core - .5, count)) * Width;
    double norm = 0;
    for (int k = 0; k < Width; k++) {
        float mean = 0;
        for (int i = 0; i < Core; i++)
            mean += features[offsets[i] + k];
        norm += mean * mean;
    }
    return fmax(0, 1 - norm / (Core * Core * Tiles));
}

int motif_find(const float *reference, int count, double from, double to, const float *target, int frames,
               double duration, int mode, MotifMatch *matches, int capacity, int (*cancel)(void *),
               void *context) {
    if (!reference || !target || !matches || capacity < 1 || frames < 0 || count < 3 || frames > 20000 ||
        count > 20000 ||
        !(from >= 0 && to <= count + .00001 && to - from >= 2.5 && duration > frames - 1.00001 &&
          duration <= frames + .00001))
        return -1;
    if (frames < 3)
        return 0;
    Timeline t = {.video = target, .count = frames};
    Template q = {.reference = reference, .count = count};
    int status = prepare(&q, &t, reference, count, from, to - from, cancel, context);
    if (!status)
        status = search(&q, &t, from, to, duration, mode, matches, capacity, cancel, context);
    if (t.byLag)
        for (int i = 0; i < frames; i++)
            free(t.byLag[i]);
    free(t.byLag);
    free(t.objects);
    free(t.similarity);
    free(t.first);
    free(t.last);
    free(t.path);
    return status;
}
