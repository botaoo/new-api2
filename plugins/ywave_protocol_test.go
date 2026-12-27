package plugins_test

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/pkg/jsplugin"
	builtinplugins "github.com/QuantumNous/new-api/plugins"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestYWaveSoraProtocol(t *testing.T) {
	source, err := builtinplugins.Source("ywave")
	require.NoError(t, err)
	plugin, err := jsplugin.NewRegistry().RegisterFactory(source, jsplugin.Options{Key: "ywave"})
	require.NoError(t, err)

	decode := func(value any, model string) (map[string]any, error) {
		result, callErr := plugin.Engine.CallPath(t.Context(), "protocols", []string{"openai_video", "decodeRequest"}, map[string]any{
			"model": model, "body": map[string]any{"kind": "json", "value": value},
		})
		if callErr != nil {
			return nil, callErr
		}
		encoded, marshalErr := common.Marshal(result)
		if marshalErr != nil {
			return nil, marshalErr
		}
		var decoded map[string]any
		if unmarshalErr := common.Unmarshal(encoded, &decoded); unmarshalErr != nil {
			return nil, unmarshalErr
		}
		return decoded, nil
	}

	catalog := map[string]any{"data": []any{
		map[string]any{"code": "video-i2v", "displayName": "动态视频", "category": "VIDEO_I2V", "status": "ACTIVE", "externalEnabled": true, "variants": []any{
			map[string]any{"code": "720P", "displayName": "720P", "billingUnit": "SECOND", "parameterCombinations": []any{map[string]any{"fields": []any{map[string]any{"key": "resolution", "options": []any{map[string]any{"value": "720p"}}}}}}},
		}},
		map[string]any{"code": "video-off", "displayName": "停用视频", "category": "VIDEO_R2V", "status": "INACTIVE", "externalEnabled": true, "variants": []any{map[string]any{"code": "720P", "billingUnit": "CALL"}}},
		map[string]any{"code": "image", "displayName": "图片模型", "category": "IMAGE", "status": "ACTIVE", "externalEnabled": true, "variants": []any{map[string]any{"code": "720P", "billingUnit": "CALL"}}},
	}}
	first, err := plugin.Engine.Call(t.Context(), "convertResponse", map[string]any{}, map[string]any{"status": 200, "body": map[string]any{"data": []any{"video-i2v", "video-off", "image"}}})
	require.NoError(t, err)
	firstMap := decodePluginValue(t, first)
	second, err := plugin.Engine.Call(t.Context(), "convertResponse", map[string]any{"state": firstMap["state"]}, map[string]any{"status": 200, "body": catalog})
	require.NoError(t, err)
	converted := decodePluginValue(t, second)["body"].(map[string]any)["data"].([]any)
	require.Len(t, converted, 1)
	model := converted[0].(map[string]any)["id"].(string)
	assert.Contains(t, model, "动态视频")
	assert.Contains(t, model, "720P")
	assert.Contains(t, model, "按秒")

	t.Run("maps live display model to upstream id and filters unsupported canvas preset", func(t *testing.T) {
		ctx := jsplugin.WithFetcher(t.Context(), func(_ context.Context, request jsplugin.FetchRequest) (jsplugin.FetchResponse, error) {
			assert.Equal(t, "https://yw.ljvideo.cn/api/model-catalog", request.URL)
			body, marshalErr := json.Marshal(catalog)
			return jsplugin.FetchResponse{Status: 200, Body: body}, marshalErr
		})
		decodedValue, callErr := plugin.Engine.CallPath(ctx, "protocols", []string{"openai_video", "decodeRequest"}, map[string]any{
			"model": model, "body": map[string]any{"kind": "json", "value": map[string]any{"model": model, "prompt": "animate", "preset": "canvas", "size": "720x1280"}},
		})
		require.NoError(t, callErr)
		decoded := decodePluginValue(t, decodedValue)
		requestBody := decoded["requestBody"].(map[string]any)
		assert.NotContains(t, requestBody, "preset")
		submitted, callErr := plugin.Engine.Call(ctx, "buildSubmitRequest", map[string]any{
			"model": model, "upstreamModel": model, "baseUrl": "https://yw.ljvideo.cn/api/compat/v1", "authHeader": "secret", "publicTaskId": "task-public",
			"requestBody": requestBody,
		})
		require.NoError(t, callErr)
		body := decodePluginValue(t, submitted)
		assert.Equal(t, "video-i2v", body["body"].(map[string]any)["model"])
		assert.Equal(t, "720x1280", body["body"].(map[string]any)["size"])
		assert.Equal(t, "Bearer secret", body["headers"].(map[string]any)["Authorization"])
		assert.NotEmpty(t, body["headers"].(map[string]any)["Idempotency-Key"])
		submittedWithClientKey, callErr := plugin.Engine.Call(ctx, "buildSubmitRequest", map[string]any{
			"model": model, "baseUrl": "https://yw.ljvideo.cn/api/compat/v1", "authHeader": "secret", "publicTaskId": "task-public",
			"requestHeaders": map[string]any{"idempotency-key": "0123456789abcdef"}, "requestBody": requestBody,
		})
		require.NoError(t, callErr)
		assert.Equal(t, "0123456789abcdef", decodePluginValue(t, submittedWithClientKey)["headers"].(map[string]any)["Idempotency-Key"])
	})

	for _, test := range []struct {
		name    string
		request map[string]any
		message string
	}{
		{"size format", map[string]any{"size": "480p"}, "size must match"},
		{"size dimensions", map[string]any{"size": "720x1280", "width": 720, "height": 720}, "size must match width and height"},
		{"paired dimensions", map[string]any{"width": 720}, "width and height must be provided together"},
		{"unsupported field", map[string]any{"seed": 3}, "unsupported video field"},
		{"n limited to one", map[string]any{"n": 2}, "n must be 1"},
		{"content prompt match", map[string]any{"metadata": map[string]any{"content": []any{map[string]any{"type": "text", "text": "other"}}}}, "metadata.content text must match prompt"},
		{"public https image", map[string]any{"image": "http://example.com/image.png"}, "public HTTPS"},
	} {
		t.Run("rejects "+test.name, func(t *testing.T) {
			request := map[string]any{"model": model, "prompt": "animate"}
			for key, value := range test.request {
				request[key] = value
			}
			_, callErr := decode(request, model)
			require.ErrorContains(t, callErr, test.message)
		})
	}
	_, err = decode(map[string]any{"model": model, "prompt": "animate", "size": "854x480"}, model)
	require.NoError(t, err, "official Sora docs allow the Infinite Canvas size 854x480")

	t.Run("multipart frame validation and supported file forwarding", func(t *testing.T) {
		body := map[string]any{"kind": "multipart", "fields": map[string]any{"model": []any{model}, "prompt": []any{"animate"}, "mode": []any{"frames"}, "preset": []any{"canvas"}}, "files": []any{
			map[string]any{"field": "first_frame", "ref": "request_file:first_frame", "filename": "first.png", "size": 100},
			map[string]any{"field": "last_frame", "ref": "request_file:last_frame", "filename": "last.png", "size": 100},
		}}
		decoded, callErr := plugin.Engine.CallPath(t.Context(), "protocols", []string{"openai_video", "decodeRequest"}, map[string]any{"model": model, "body": body})
		require.NoError(t, callErr)
		requestBody := decodePluginValue(t, decoded)["requestBody"].(map[string]any)
		assert.NotContains(t, requestBody["fields"].(map[string]any), "preset")
		_, callErr = plugin.Engine.CallPath(t.Context(), "protocols", []string{"openai_video", "decodeRequest"}, map[string]any{"model": model, "body": map[string]any{
			"kind": "multipart", "fields": map[string]any{"prompt": []any{"animate"}, "last_frame": []any{"https://cdn.example/last.png"}}, "files": []any{},
		}})
		require.ErrorContains(t, callErr, "last_frame requires first_frame")

		_, callErr = plugin.Engine.CallPath(t.Context(), "protocols", []string{"openai_video", "decodeRequest"}, map[string]any{"model": model, "body": map[string]any{
			"kind": "multipart", "fields": map[string]any{"prompt": []any{"animate"}, "mode": []any{"frames"}}, "files": []any{
				map[string]any{"field": "input_reference", "ref": "request_file:input_reference:0", "filename": "first.png", "size": 100, "mimeType": "image/png"},
				map[string]any{"field": "last_frame", "ref": "request_file:last_frame:0", "filename": "last.png", "size": 100, "mimeType": "image/png"},
			},
		}})
		require.NoError(t, callErr)

		_, callErr = plugin.Engine.CallPath(t.Context(), "protocols", []string{"openai_video", "decodeRequest"}, map[string]any{"model": model, "body": map[string]any{
			"kind": "multipart", "fields": map[string]any{"prompt": []any{"animate"}}, "files": []any{
				map[string]any{"field": "first_frame", "ref": "request_file:first_frame:0", "filename": "first.pdf", "size": 100, "mimeType": "application/pdf"},
			},
		}})
		require.ErrorContains(t, callErr, "must be a PNG, JPEG, or WebP image")

		_, callErr = plugin.Engine.CallPath(t.Context(), "protocols", []string{"openai_video", "decodeRequest"}, map[string]any{"model": model, "body": map[string]any{
			"kind": "multipart", "fields": map[string]any{"prompt": []any{"animate"}}, "files": []any{
				map[string]any{"field": "first_frame", "ref": "request_file:first_frame:0", "filename": "first.png", "size": 5*1024*1024 + 1, "mimeType": "image/png"},
			},
		}})
		require.ErrorContains(t, callErr, "reference images must be at most 5 MiB each")
	})

	t.Run("translates Infinite Canvas multipart fields to the Sora contract", func(t *testing.T) {
		body := map[string]any{"kind": "multipart", "fields": map[string]any{
			"model": []any{model}, "prompt": []any{"animate"}, "size": []any{"16:9"}, "resolution_name": []any{"720p"},
			"preset": []any{"normal"}, "video_generate_audio": []any{"false"}, "video_watermark": []any{"false"},
			"first_frame_url": []any{"https://cdn.example/first.png"}, "last_frame_url": []any{"https://cdn.example/last.png"},
		}, "files": []any{}}
		decodedValue, callErr := plugin.Engine.CallPath(t.Context(), "protocols", []string{"openai_video", "decodeRequest"}, map[string]any{"model": model, "body": body})
		require.NoError(t, callErr)
		requestBody := decodePluginValue(t, decodedValue)["requestBody"].(map[string]any)
		fields := requestBody["fields"].(map[string]any)
		assert.NotContains(t, fields, "size")
		assert.Equal(t, []any{"16:9"}, fields["ratio"])
		assert.NotContains(t, fields, "preset")
		assert.NotContains(t, fields, "video_generate_audio")
		assert.NotContains(t, fields, "video_watermark")
		metadata := fields["metadata"].([]any)[0].(string)
		var parsed map[string]any
		require.NoError(t, json.Unmarshal([]byte(metadata), &parsed))
		content := parsed["content"].([]any)
		require.Len(t, content, 2)
		assert.Equal(t, "first_frame", content[0].(map[string]any)["role"])
		assert.Equal(t, "last_frame", content[1].(map[string]any)["role"])

		fetchContext := jsplugin.WithFetcher(t.Context(), func(_ context.Context, _ jsplugin.FetchRequest) (jsplugin.FetchResponse, error) {
			body, marshalErr := json.Marshal(catalog)
			return jsplugin.FetchResponse{Status: 200, Body: body}, marshalErr
		})
		submittedValue, callErr := plugin.Engine.Call(fetchContext, "buildSubmitRequest", map[string]any{
			"model": model, "baseUrl": "https://yw.ljvideo.cn/api/compat/v1", "authHeader": "secret", "publicTaskId": "canvas-task",
			"requestBody": requestBody,
		})
		require.NoError(t, callErr)
		submitted := decodePluginValue(t, submittedValue)
		parts := submitted["parts"].([]any)
		partNames := make([]string, 0, len(parts))
		for _, part := range parts {
			partNames = append(partNames, part.(map[string]any)["name"].(string))
		}
		assert.Contains(t, partNames, "ratio")
		assert.NotContains(t, partNames, "preset")
		assert.NotContains(t, partNames, "video_watermark")
	})

	t.Run("maps Canvas upload names and preserves legal Sora first-frame pairs", func(t *testing.T) {
		decodedValue, callErr := plugin.Engine.CallPath(t.Context(), "protocols", []string{"openai_video", "decodeRequest"}, map[string]any{"model": model, "body": map[string]any{
			"kind": "multipart", "fields": map[string]any{"prompt": []any{"animate"}, "mode": []any{"frames"}}, "files": []any{
				map[string]any{"field": "first_frame_url", "ref": "request_file:first_frame_url:0", "filename": "first.png", "size": 100},
				map[string]any{"field": "last_frame_url", "ref": "request_file:last_frame_url:0", "filename": "last.png", "size": 100},
			},
		}})
		require.NoError(t, callErr)
		requestBody := decodePluginValue(t, decodedValue)["requestBody"].(map[string]any)
		fetchContext := jsplugin.WithFetcher(t.Context(), func(_ context.Context, _ jsplugin.FetchRequest) (jsplugin.FetchResponse, error) {
			body, marshalErr := json.Marshal(catalog)
			return jsplugin.FetchResponse{Status: 200, Body: body}, marshalErr
		})
		submittedValue, callErr := plugin.Engine.Call(fetchContext, "buildSubmitRequest", map[string]any{
			"model": model, "baseUrl": "https://yw.ljvideo.cn/api/compat/v1", "authHeader": "secret", "publicTaskId": "canvas-files",
			"requestBody": requestBody, "files": []any{
				map[string]any{"field": "first_frame_url", "ref": "request_file:first_frame_url:0", "filename": "first.png"},
				map[string]any{"field": "last_frame_url", "ref": "request_file:last_frame_url:0", "filename": "last.png"},
			},
		})
		require.NoError(t, callErr)
		parts := decodePluginValue(t, submittedValue)["parts"].([]any)
		fileNames := make([]string, 0, len(parts))
		for _, part := range parts {
			item := part.(map[string]any)
			if item["fileRef"] != nil {
				fileNames = append(fileNames, item["name"].(string))
			}
		}
		assert.Equal(t, []string{"first_frame", "last_frame"}, fileNames)

		imageValue, callErr := plugin.Engine.CallPath(t.Context(), "protocols", []string{"openai_video", "decodeRequest"}, map[string]any{"model": model, "body": map[string]any{
			"kind": "multipart", "fields": map[string]any{"prompt": []any{"animate"}, "mode": []any{"reference"}}, "files": []any{
				map[string]any{"field": "input_reference[]", "ref": "request_file:input_reference[]:0", "filename": "reference.png", "size": 100},
			},
		}})
		require.NoError(t, callErr)
		imageBody := decodePluginValue(t, imageValue)["requestBody"].(map[string]any)
		assert.Equal(t, []any{"reference"}, imageBody["fields"].(map[string]any)["mode"])

		urlValue, callErr := plugin.Engine.CallPath(t.Context(), "protocols", []string{"openai_video", "decodeRequest"}, map[string]any{"model": model, "body": map[string]any{
			"kind": "multipart", "fields": map[string]any{
				"prompt": []any{"animate"}, "input_reference[]": []any{"https://cdn.example/reference.png"},
				"video_reference[]": []any{"https://cdn.example/reference.mp4"}, "audio_reference[]": []any{"https://cdn.example/reference.wav"},
			}, "files": []any{},
		}})
		require.NoError(t, callErr)
		urlFields := decodePluginValue(t, urlValue)["requestBody"].(map[string]any)["fields"].(map[string]any)
		assert.NotContains(t, urlFields, "input_reference[]")
		content := urlFields["metadata"].([]any)[0].(string)
		assert.Contains(t, content, "reference_video")
		assert.Contains(t, content, "reference_audio")
	})

	t.Run("applies live model ratio, duration, and media limits", func(t *testing.T) {
		restrictedCatalog := map[string]any{"data": []any{
			map[string]any{"code": "restricted-video", "displayName": "受限视频", "category": "VIDEO_R2V", "status": "ACTIVE", "externalEnabled": true, "variants": []any{
				map[string]any{"code": "720P", "displayName": "720P", "billingUnit": "SECOND", "parameterCombinations": []any{map[string]any{
					"modes": []any{"text", "frames", "reference"}, "maxImages": 1, "maxVideos": 1, "maxAudios": 1, "maxTotalReferences": 2, "audioRequiresVisual": true,
					"fields": []any{
						map[string]any{"key": "resolution", "options": []any{map[string]any{"value": "720p"}}},
						map[string]any{"key": "ratio", "options": []any{map[string]any{"value": "16:9"}}},
						map[string]any{"key": "duration", "min": 10, "max": 20, "step": 5},
					},
				}}},
			},
			},
		}}
		modelName := "受限视频 · 720P · 按秒"
		fetchContext := jsplugin.WithFetcher(t.Context(), func(_ context.Context, _ jsplugin.FetchRequest) (jsplugin.FetchResponse, error) {
			body, marshalErr := json.Marshal(restrictedCatalog)
			return jsplugin.FetchResponse{Status: 200, Body: body}, marshalErr
		})
		build := func(request map[string]any) error {
			_, callErr := plugin.Engine.Call(fetchContext, "buildSubmitRequest", map[string]any{
				"model": modelName, "baseUrl": "https://yw.ljvideo.cn/api/compat/v1", "authHeader": "secret", "publicTaskId": "capability-task",
				"requestBody": request,
			})
			return callErr
		}
		require.ErrorContains(t, build(map[string]any{"model": modelName, "prompt": "animate", "seconds": "5", "metadata": map[string]any{"ratio": "16:9"}}), "duration range")
		require.ErrorContains(t, build(map[string]any{"model": modelName, "prompt": "animate", "metadata": map[string]any{"ratio": "16:9"}}), "duration range")
		require.ErrorContains(t, build(map[string]any{"model": modelName, "prompt": "animate", "seconds": "15", "metadata": map[string]any{"ratio": "1:1"}}), "ratio is not supported")
		require.NoError(t, build(map[string]any{"model": modelName, "prompt": "animate", "seconds": "15", "metadata": map[string]any{"ratio": "16:9", "content": []any{map[string]any{"type": "image_url", "image_url": map[string]any{"url": "https://cdn.example/image.png"}, "role": "reference_image"}}}}))
		aliasRequest := map[string]any{"multipart": true, "fields": map[string]any{
			"model": []any{modelName}, "prompt": []any{"animate"}, "seconds": []any{"15"}, "mode": []any{"reference"}, "ratio": []any{"16:9"},
			"image": []any{"https://cdn.example/same.png"}, "image[]": []any{"https://cdn.example/same.png"}, "images": []any{"https://cdn.example/same.png"},
		}, "files": []any{}}
		aliasValue, aliasErr := plugin.Engine.Call(fetchContext, "buildSubmitRequest", map[string]any{
			"model": modelName, "baseUrl": "https://yw.ljvideo.cn/api/compat/v1", "authHeader": "secret", "publicTaskId": "alias-task",
			"requestBody": aliasRequest,
		})
		require.NoError(t, aliasErr, "matching image aliases count as one image against model limits")
		aliasParts := decodePluginValue(t, aliasValue)["parts"].([]any)
		for _, name := range []string{"image", "image[]", "images"} {
			found := false
			for _, part := range aliasParts {
				if part.(map[string]any)["name"] == name {
					found = true
				}
			}
			assert.True(t, found, "preserve documented image alias %s for upstream validation", name)
		}
		require.ErrorContains(t, build(map[string]any{"model": modelName, "prompt": "animate", "seconds": "15", "metadata": map[string]any{"content": []any{
			map[string]any{"type": "image_url", "image_url": map[string]any{"url": "https://cdn.example/one.png"}, "role": "reference_image"},
			map[string]any{"type": "image_url", "image_url": map[string]any{"url": "https://cdn.example/two.png"}, "role": "reference_image"},
		}}}), "image references exceed")
	})

	t.Run("infers frames mode from uploaded files before model capability validation", func(t *testing.T) {
		frameCatalog := map[string]any{"data": []any{
			map[string]any{"code": "frame-video", "displayName": "首尾帧视频", "category": "VIDEO_I2V", "status": "ACTIVE", "externalEnabled": true, "variants": []any{
				map[string]any{"code": "720P", "displayName": "720P", "billingUnit": "SECOND", "parameterCombinations": []any{map[string]any{
					"modes": []any{"frames"}, "fields": []any{map[string]any{"key": "resolution", "options": []any{map[string]any{"value": "720p"}}}},
				}}},
			}},
		}}
		ctx := jsplugin.WithFetcher(t.Context(), func(_ context.Context, _ jsplugin.FetchRequest) (jsplugin.FetchResponse, error) {
			body, marshalErr := json.Marshal(frameCatalog)
			return jsplugin.FetchResponse{Status: 200, Body: body}, marshalErr
		})
		value, callErr := plugin.Engine.Call(ctx, "buildSubmitRequest", map[string]any{
			"model": "首尾帧视频 · 720P · 按秒", "baseUrl": "https://yw.ljvideo.cn/api/compat/v1", "authHeader": "secret", "publicTaskId": "frame-task",
			"requestBody": map[string]any{"multipart": true, "fields": map[string]any{"prompt": []any{"animate"}}},
			"files":       []any{map[string]any{"field": "first_frame", "ref": "request_file:first_frame", "filename": "first.png", "size": 100, "mimeType": "image/png"}},
		})
		require.NoError(t, callErr)
		parts := decodePluginValue(t, value)["parts"].([]any)
		found := false
		for _, part := range parts {
			item := part.(map[string]any)
			if item["name"] == "first_frame" && item["fileRef"] == "request_file:first_frame" {
				found = true
				break
			}
		}
		assert.True(t, found)
	})

	t.Run("maps task states and preserves upstream errors", func(t *testing.T) {
		for _, test := range []struct{ upstream, want string }{{"queued", "QUEUED"}, {"in_progress", "IN_PROGRESS"}, {"completed", "SUCCESS"}, {"failed", "FAILURE"}} {
			value, callErr := plugin.Engine.Call(t.Context(), "parseTaskResult", map[string]any{}, map[string]any{"status": test.upstream})
			require.NoError(t, callErr)
			assert.Equal(t, test.want, decodePluginValue(t, value)["status"])
		}
		value, callErr := plugin.Engine.Call(t.Context(), "parseTaskResult", map[string]any{}, map[string]any{"error": map[string]any{"code": "invalid_request", "message": "bad preset"}})
		require.NoError(t, callErr)
		assert.Equal(t, "FAILURE", decodePluginValue(t, value)["status"])
		assert.Contains(t, decodePluginValue(t, value)["reason"], "bad preset")
	})

	t.Run("content request forwards one range and rejects multiple ranges", func(t *testing.T) {
		context := map[string]any{"artifactKey": "video", "upstreamTaskId": "task /id", "baseUrl": "https://yw.ljvideo.cn/api/compat/v1", "apiKey": "key", "clientRequest": map[string]any{"method": "GET", "headers": map[string]any{"Range": "bytes=0-10"}}}
		value, callErr := plugin.Engine.Call(t.Context(), "buildContentRequest", context)
		require.NoError(t, callErr)
		request := decodePluginValue(t, value)
		assert.Equal(t, "https://yw.ljvideo.cn/api/compat/v1/videos/task%20%2Fid/content", request["url"])
		assert.Equal(t, "bytes=0-10", request["headers"].(map[string]any)["Range"])
		context["clientRequest"] = map[string]any{"method": "GET", "headers": map[string]any{"Range": "bytes=0-10,20-30"}}
		_, callErr = plugin.Engine.Call(t.Context(), "buildContentRequest", context)
		require.ErrorContains(t, callErr, "单段 Range")
	})
}
